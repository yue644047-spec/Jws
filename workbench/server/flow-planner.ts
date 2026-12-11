import { randomUUID } from 'node:crypto';
import type {
  AgentManifest,
  DirectorProject,
  FlowEdge,
  FlowGraph,
  FlowKind,
  FlowNode,
  ProjectMemoryEntry,
} from '../shared/director.ts';
import type { StudioConfig } from './config.ts';
import { recommendAgentForTask } from './director-assets.ts';
import { hasDeepSeekCredential } from './executables.ts';
import type { PipelineRunners } from './runners.ts';

export type FlowPlanNode = Omit<FlowNode, 'status' | 'latestAttemptId' | 'artifactIds' | 'retryCount'>;

export interface FlowPlanResult {
  title: string;
  kind: FlowKind;
  rationale: string;
  nodes: FlowPlanNode[];
  edges: FlowEdge[];
  source: 'llm' | 'heuristic_fallback';
}

export interface FlowSuitePlanItem {
  slug: string;
  title: string;
  kind: FlowKind;
  summary: string;
  upstreamSlugs: string[];
  nodes: FlowPlanNode[];
  edges: FlowEdge[];
}

export interface FlowSuitePlanResult {
  rationale: string;
  flows: FlowSuitePlanItem[];
  source: 'llm' | 'heuristic_fallback';
}

const VALID_FLOW_KINDS = new Set<FlowKind>([
  'execution',
  'blueprint',
  'research',
  'gameplay',
  'frontend',
  'backend',
  'art_audio',
  'qa',
  'release',
]);

function wouldCreateCycle(adj: Map<string, string[]>, from: string, to: string): boolean {
  if (from === to) return true;
  const visited = new Set<string>();
  const stack = [to];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (current === from) return true;
    if (visited.has(current)) continue;
    visited.add(current);
    for (const next of adj.get(current) ?? []) {
      if (!visited.has(next)) stack.push(next);
    }
  }
  return false;
}

function extractJsonObject(raw: string): Record<string, unknown> | null {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/iu.exec(raw);
  const candidate = fenced?.[1] ?? raw;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  try {
    const parsed = JSON.parse(candidate.slice(start, end + 1)) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function formatAgentsForPlannerPrompt(agents: AgentManifest[]): string[] {
  const specialized = agents.filter(a => a.id !== 'dev-builtin' && a.id !== 'agent-builder');
  const fallback = agents.filter(a => a.id === 'dev-builtin');
  const lines = specialized.map(
    a =>
      `- ${a.id}（${a.name} · ${a.category} · ${a.permissionCap.canWriteCode ? '可写代码' : '只读/文档'}）[技能: ${a.skills.slice(0, 6).join(', ') || '通用'}]：${a.summary}`,
  );
  for (const fb of fallback) {
    lines.push(`- ${fb.id}（${fb.name} · 仅在以上细分岗位均不适用时的最后兜底）：${fb.summary}`);
  }
  return lines;
}

export function parseAndValidateFlowPlan(
  rawText: string,
  fallbackTitle: string,
  agents: AgentManifest[],
  budgetLimitUsd: number,
  preferredKind: FlowKind = 'execution',
  projectHint = '',
): FlowPlanResult | null {
  const parsed = extractJsonObject(rawText);
  if (!parsed) return null;

  const rawNodes = Array.isArray(parsed.nodes) ? parsed.nodes : [];
  if (rawNodes.length === 0) return null;

  const rawKind = typeof parsed.kind === 'string' ? parsed.kind.trim() : '';
  const kind: FlowKind = VALID_FLOW_KINDS.has(rawKind as FlowKind) ? (rawKind as FlowKind) : preferredKind;

  const validAgentIds = new Set(agents.map(a => a.id));
  const seenIds = new Set<string>();
  const nodes: FlowPlanNode[] = [];

  for (let i = 0; i < rawNodes.length; i++) {
    const item = rawNodes[i] as Record<string, unknown> | undefined;
    if (!item || typeof item !== 'object') continue;

    let id = typeof item.id === 'string' && item.id.trim() ? item.id.trim() : `step-${String(i + 1)}`;
    if (seenIds.has(id)) id = `${id}-${String(i + 1)}`;
    seenIds.add(id);

    const title = typeof item.title === 'string' && item.title.trim() ? item.title.trim().slice(0, 48) : `步骤 ${String(i + 1)}`;
    const plainSummary =
      typeof item.plainSummary === 'string' && item.plainSummary.trim()
        ? item.plainSummary.trim()
        : `${title}：按冻结验收标准完成隔离开发与测试验证`;
    const inputs = Array.isArray(item.inputs) ? item.inputs.map(String).filter(Boolean) : ['上游需求与基线'];
    const outputs = Array.isArray(item.outputs) ? item.outputs.map(String).filter(Boolean) : ['可验证改动与报告'];
    const acceptanceCriteria = Array.isArray(item.acceptanceCriteria)
      ? item.acceptanceCriteria.map(String).filter(Boolean)
      : [`${title} 功能与自动化测试通过`];
    const requestedAgent = typeof item.assignedAgentId === 'string' ? item.assignedAgentId.trim() : '';
    const shouldReassignSpecialist = !requestedAgent || !validAgentIds.has(requestedAgent) || requestedAgent === 'dev-builtin';
    let assignedAgentId: string;
    let recSkills: string[] = [];
    if (shouldReassignSpecialist && agents.length > 0) {
      const rec = recommendAgentForTask(agents, `${title} ${plainSummary}`, projectHint, kind);
      assignedAgentId = rec.agent.id;
      recSkills = rec.matchedSkills;
    } else if (validAgentIds.has(requestedAgent)) {
      assignedAgentId = requestedAgent;
    } else {
      assignedAgentId = validAgentIds.has('dev-builtin') ? 'dev-builtin' : (agents[0]?.id ?? 'dev-builtin');
    }
    const agentManifest = agents.find(a => a.id === assignedAgentId);
    const rawReqSkills = Array.isArray(item.requiredSkills) ? item.requiredSkills.map(String).filter(Boolean) : [];
    const requiredSkills =
      rawReqSkills.length > 0
        ? rawReqSkills.slice(0, 6)
        : recSkills.length > 0
          ? recSkills.slice(0, 4)
          : (agentManifest?.skills ?? []).slice(0, 3);

    nodes.push({
      id,
      title,
      plainSummary,
      inputs,
      outputs,
      acceptanceCriteria,
      budgetLimitUsd:
        typeof item.budgetLimitUsd === 'number' && Number.isFinite(item.budgetLimitUsd) && item.budgetLimitUsd > 0
          ? item.budgetLimitUsd
          : budgetLimitUsd,
      timeoutMs:
        typeof item.timeoutMs === 'number' && Number.isFinite(item.timeoutMs) && item.timeoutMs >= 10_000
          ? item.timeoutMs
          : 120_000,
      assignedAgentId,
      requiredSkills,
    });
  }

  if (nodes.length === 0) return null;

  const nodeIdSet = new Set(nodes.map(n => n.id));
  const rawEdges = Array.isArray(parsed.edges) ? parsed.edges : [];
  const adj = new Map<string, string[]>();
  for (const n of nodes) adj.set(n.id, []);

  const edges: FlowEdge[] = [];
  const seenPairs = new Set<string>();
  for (let i = 0; i < rawEdges.length; i++) {
    const item = rawEdges[i] as Record<string, unknown> | undefined;
    if (!item || typeof item !== 'object') continue;
    const from = typeof item.from === 'string' ? item.from.trim() : '';
    const to = typeof item.to === 'string' ? item.to.trim() : '';
    if (!from || !to || !nodeIdSet.has(from) || !nodeIdSet.has(to)) continue;
    const pairKey = `${from}->${to}`;
    if (seenPairs.has(pairKey)) continue;
    if (wouldCreateCycle(adj, from, to)) continue;
    seenPairs.add(pairKey);
    adj.get(from)!.push(to);
    edges.push({
      id: typeof item.id === 'string' && item.id.trim() ? item.id.trim() : `e-${String(edges.length + 1)}`,
      from,
      to,
      ...(typeof item.label === 'string' && item.label.trim() ? { label: item.label.trim() } : { label: '依赖推进' }),
    });
  }

  return {
    title: typeof parsed.title === 'string' && parsed.title.trim() ? parsed.title.trim().slice(0, 60) : fallbackTitle,
    kind,
    rationale:
      typeof parsed.rationale === 'string' && parsed.rationale.trim()
        ? parsed.rationale.trim()
        : `主 Agent 已将需求拆解为 ${String(nodes.length)} 个节点、${String(edges.length)} 条依赖链路。`,
    nodes,
    edges,
    source: 'llm',
  };
}

function extractFeatureClauses(prompt: string): string[] {
  const normalized = prompt
    .replace(/^(?:请帮我|帮我|我想|我要|制作一个?|开发一个?|做一个?|实现一个?|搭建一个?)/u, '')
    .trim();
  const candidates = normalized
    .split(/[，,、；;\n]|(?:包含|包括|以及|并且|还有|同时|加上|新增|补充|和|与)/u)
    .map(s => s.replace(/^(?:支持|实现|开发|添加|需要|带有?)/u, '').trim())
    .filter(s => s.length >= 2 && s.length <= 24);
  const unique: string[] = [];
  for (const item of candidates) {
    if (!unique.includes(item)) unique.push(item);
  }
  return unique.slice(0, 4);
}

export function buildHeuristicFlowPlan(
  prompt: string,
  existingFlow: FlowGraph | null,
  agents: AgentManifest[],
  budgetLimitUsd: number,
  preferredKind?: FlowKind,
): FlowPlanResult {
  const cleanPrompt = prompt.trim();
  const hasAgent = (id: string) => agents.some(a => a.id === id);
  const leadAgent = hasAgent('project-lead-builtin') ? 'project-lead-builtin' : (agents[0]?.id ?? 'dev-builtin');
  const devAgent = hasAgent('dev-builtin') ? 'dev-builtin' : (agents[0]?.id ?? 'dev-builtin');
  const qaAgent = hasAgent('qa-readonly') ? 'qa-readonly' : devAgent;
  const researchAgent = hasAgent('researcher-builtin') ? 'researcher-builtin' : leadAgent;

  const isModifyCmd =
    Boolean(existingFlow && existingFlow.nodes.length >= 2) &&
    /(?:加一个|增加一个?|新增一个?|补充一个?|插入|加节点|改成|在.+前|在.+后)/u.test(cleanPrompt);

  if (isModifyCmd && existingFlow) {
    const newId = `step-${randomUUID().slice(0, 6)}`;
    const cleanLabel = cleanPrompt
      .replace(/^.*?(?:加一个|增加一个?|新增一个?|补充一个?)/u, '')
      .replace(/[。.!！]/gu, '')
      .trim()
      .slice(0, 24) || '新增专项验证节点';
    const existingNodes: FlowPlanNode[] = existingFlow.nodes.map(n => ({
      id: n.id,
      title: n.title,
      plainSummary: n.plainSummary,
      inputs: n.inputs,
      outputs: n.outputs,
      acceptanceCriteria: n.acceptanceCriteria,
      budgetLimitUsd: n.budgetLimitUsd,
      timeoutMs: n.timeoutMs,
      assignedAgentId: n.assignedAgentId,
    }));
    const existingEdges: FlowEdge[] = [...existingFlow.edges];

    const outCounts = new Map<string, number>();
    for (const e of existingEdges) outCounts.set(e.from, (outCounts.get(e.from) ?? 0) + 1);
    const leafNodes = existingNodes.filter(n => (outCounts.get(n.id) ?? 0) === 0);
    const anchor = leafNodes[leafNodes.length - 1] ?? existingNodes[existingNodes.length - 1]!;
    const newRec = recommendAgentForTask(agents, cleanPrompt);
    const newNode: FlowPlanNode = {
      id: newId,
      title: cleanLabel,
      plainSummary: `按最新指令追加：「${cleanPrompt}」`,
      inputs: [anchor.title],
      outputs: ['新增验证结果与产物'],
      acceptanceCriteria: [`完成「${cleanLabel}」并通过检查`],
      budgetLimitUsd,
      timeoutMs: 120_000,
      assignedAgentId: /只读验收|终验/u.test(cleanLabel) ? qaAgent : newRec.agent.id,
      requiredSkills: /只读验收|终验/u.test(cleanLabel) ? ['performance-optimization'] : newRec.matchedSkills,
    };

    return {
      title: existingFlow.title,
      kind: preferredKind ?? existingFlow.kind ?? 'execution',
      rationale: `主 Agent 已根据修改指令在现有流程图「${anchor.title}」之后接入新节点「${cleanLabel}」，并指派给「${newRec.agent.name}」（技能：${newRec.matchedSkills.join(', ') || '通用'}）。`,
      nodes: [...existingNodes, newNode],
      edges: [
        ...existingEdges,
        { id: `e-${randomUUID().slice(0, 6)}`, from: anchor.id, to: newId, label: '按指令追加' },
      ],
      source: 'heuristic_fallback',
    };
  }

  const isResearch = preferredKind === 'research' || /调研|对比|选型|评估|可行性/u.test(cleanPrompt);
  if (isResearch) {
    const pocRec = recommendAgentForTask(agents, cleanPrompt);
    return {
      title: `调研流程：${cleanPrompt.slice(0, 18)}`,
      kind: preferredKind ?? 'research',
      rationale: '主 Agent 识别为技术调研/选型需求，已自动拆解为「资料比对 → 原型实测 → 只读结论核对」3 阶段流程图。',
      nodes: [
        {
          id: 'res-compare',
          title: '多方案调研与风险比对',
          plainSummary: `针对「${cleanPrompt.slice(0, 40)}」收集架构、性能与许可证依据`,
          inputs: ['调研目标'],
          outputs: ['方案对比矩阵'],
          acceptanceCriteria: ['列出关键优缺点及来源依据'],
          budgetLimitUsd,
          timeoutMs: 120_000,
          assignedAgentId: researchAgent,
          requiredSkills: ['game-docs'],
        },
        {
          id: 'res-poc',
          title: '最小可复现原型验证',
          plainSummary: '在隔离分支编写最小验证样例，实际运行验证假设',
          inputs: ['方案对比矩阵'],
          outputs: ['可运行 PoC 与日志'],
          acceptanceCriteria: ['原型脚本或构建可复现通过'],
          budgetLimitUsd,
          timeoutMs: 120_000,
          assignedAgentId: pocRec.agent.category === 'engineering' ? pocRec.agent.id : devAgent,
          requiredSkills: pocRec.matchedSkills,
        },
        {
          id: 'res-qa',
          title: '只读核对与方案结论冻结',
          plainSummary: '由独立只读验收官核实无编造结论并生成最终选型建议',
          inputs: ['可运行 PoC 与日志'],
          outputs: ['定版调研结论'],
          acceptanceCriteria: ['结论有测试依据', '只读验收 PASS'],
          budgetLimitUsd,
          timeoutMs: 120_000,
          assignedAgentId: qaAgent,
          requiredSkills: ['performance-optimization'],
        },
      ],
      edges: [
        { id: 'er-1', from: 'res-compare', to: 'res-poc', label: '原型实测' },
        { id: 'er-2', from: 'res-poc', to: 'res-qa', label: '提交审核' },
      ],
      source: 'heuristic_fallback',
    };
  }

  const isGame = /游戏|zombie|僵尸|血条|关卡|物理|战斗|刷怪|地图|玩家|godot|unity|phaser|three|unreal|pygame|bevy/iu.test(cleanPrompt);
  const clauses = extractFeatureClauses(cleanPrompt);
  const detailClauses = clauses.length > 1 ? clauses.slice(1) : clauses;
  const branchA =
    detailClauses.find(c => /逻辑|后端|接口|移动|射击|攻击|战斗|物理|数据|算法|ai|敌人|僵尸|刷怪|寻路|api|server|桌面端|electron|python|fastapi|cli|脚本|数据清洗|excel|csv|对账|爬虫/iu.test(c)) ??
    clauses.find(c => /逻辑|后端|接口|移动|射击|攻击|战斗|物理|数据|算法|ai|敌人|僵尸|刷怪|寻路|api|server|桌面端|electron|python|fastapi|cli|脚本|数据清洗|excel|csv|对账|爬虫/iu.test(c)) ??
    clauses[0] ??
    (isGame ? '核心玩法与碰撞逻辑' : '核心逻辑与接口实现');
  const branchB =
    clauses.find(c => c !== branchA && /界面|ui|血条|hud|前端|交互|页面|展示|关卡|波次|特效|菜单|后台|美化|落地页|网页设计|设计系统|视觉|情报|检索/iu.test(c)) ??
    clauses.find(c => c !== branchA) ??
    (isGame ? 'HUD 血条与关卡交互' : '前端交互与状态联动');
  const branchC =
    clauses.find(c => c !== branchA && c !== branchB && /测试|单测|回归|压力|压测|安全|漏洞|审计|权限|音效|音频|shader|着色器|存档|打包|导出|架构图|时序图|技术文档|规格书/iu.test(c)) ?? null;

  const engineMatch = cleanPrompt.match(/godot|gdscript|unity|csharp|unreal|ue5|three\.?js|webgl|phaser|pixijs|bevy|ebitengine|love2d|pygame|defold|roblox/iu);
  const projectHint = engineMatch ? engineMatch[0] : (isGame ? 'game' : '');
  const freezeAgent = hasAgent('docs-architect') ? 'docs-architect' : leadAgent;
  const recA = recommendAgentForTask(agents, branchA, projectHint, isGame ? 'gameplay' : 'backend');
  const recB = recommendAgentForTask(agents, branchB, projectHint, 'frontend');
  const recC = branchC ? recommendAgentForTask(agents, branchC, projectHint, 'qa') : null;

  const nodes: FlowPlanNode[] = [
    {
      id: 'step-freeze',
      title: '需求拆解与测试基线冻结',
      plainSummary: `主 Agent 围绕「${cleanPrompt.slice(0, 48)}」锁定验收清单、接口契约与受保护测试基线`,
      inputs: ['用户一句话需求'],
      outputs: ['冻结验收清单', '模块接口契约'],
      acceptanceCriteria: ['验收清单逐条明确', '基线仓库状态干净'],
      budgetLimitUsd,
      timeoutMs: 120_000,
      assignedAgentId: freezeAgent,
      requiredSkills: ['router', 'game-docs'],
    },
    {
      id: 'step-core',
      title: branchA,
      plainSummary: `由「${recA.agent.name}」在独立 Worktree 分支实现「${branchA}」并完成单元自测`,
      inputs: ['冻结验收清单'],
      outputs: [`${branchA}源码与单测`],
      acceptanceCriteria: [`${branchA}功能可用`, '自动化测试退出码 0'],
      budgetLimitUsd,
      timeoutMs: 120_000,
      assignedAgentId: recA.agent.id,
      requiredSkills: recA.matchedSkills,
    },
    {
      id: 'step-ui',
      title: branchB,
      plainSummary: `由「${recB.agent.name}」在独立 Worktree 分支并行完成「${branchB}」及联动反馈`,
      inputs: ['冻结验收清单'],
      outputs: [`${branchB}组件与样式`],
      acceptanceCriteria: [`${branchB}展示完整`, '类型检查无错误'],
      budgetLimitUsd,
      timeoutMs: 120_000,
      assignedAgentId: recB.agent.id,
      requiredSkills: recB.matchedSkills,
    },
  ];

  const edges: FlowEdge[] = [
    { id: 'e-freeze-core', from: 'step-freeze', to: 'step-core', label: '并行分叉' },
    { id: 'e-freeze-ui', from: 'step-freeze', to: 'step-ui', label: '并行分叉' },
  ];

  if (branchC && recC) {
    nodes.push({
      id: 'step-extra',
      title: branchC,
      plainSummary: `由「${recC.agent.name}」负责「${branchC}」专项实现与边界验证`,
      inputs: [`${branchA}源码与单测`],
      outputs: ['专项实现与验证'],
      acceptanceCriteria: [`${branchC}通过`],
      budgetLimitUsd,
      timeoutMs: 120_000,
      assignedAgentId: recC.agent.id,
      requiredSkills: recC.matchedSkills,
    });
    edges.push({ id: 'e-core-extra', from: 'step-core', to: 'step-extra', label: '衔接专项' });
  }

  const finalId = 'step-qa-merge';
  nodes.push({
    id: finalId,
    title: '集成分支回归与只读独立验收',
    plainSummary: '按拓扑顺序合并全部并行分支，跑全量回归、防篡改校验与独立只读验收后打快照',
    inputs: branchC ? [`${branchB}组件与样式`, '专项实现与验证'] : [`${branchA}源码与单测`, `${branchB}组件与样式`],
    outputs: ['持久 Git 快照', '独立验收报告'],
    acceptanceCriteria: ['全量回归测试全绿', '受保护测试完好', '独立验收 PASS'],
    budgetLimitUsd,
    timeoutMs: 120_000,
    assignedAgentId: qaAgent,
    requiredSkills: ['godot-gdscript-headless-testing', 'performance-optimization'],
  });

  if (branchC) {
    edges.push({ id: 'e-extra-qa', from: 'step-extra', to: finalId, label: '汇合验收' });
  } else {
    edges.push({ id: 'e-core-qa', from: 'step-core', to: finalId, label: '汇合验收' });
  }
  edges.push({ id: 'e-ui-qa', from: 'step-ui', to: finalId, label: '汇合验收' });

  const rolePreview = [recA.agent.name, recB.agent.name, ...(recC ? [recC.agent.name] : [])]
    .filter((v, i, arr) => arr.indexOf(v) === i)
    .join(' + ');

  return {
    title: isGame ? `Game Flow · ${cleanPrompt.slice(0, 14)}` : `主线推进 · ${cleanPrompt.slice(0, 16)}`,
    kind: preferredKind ?? (isGame ? 'blueprint' : 'execution'),
    rationale: `主 Agent 已自动拆解为 ${String(nodes.length)} 个节点，按专精技能分配给「${rolePreview}」并行开发，最后汇合独立只读验收。`,
    nodes,
    edges,
    source: 'heuristic_fallback',
  };
}

export async function planFlowWithLeadAgent(input: {
  config: StudioConfig;
  runners: PipelineRunners;
  project: DirectorProject;
  prompt: string;
  existingFlow: FlowGraph | null;
  agents: AgentManifest[];
  memories: ProjectMemoryEntry[];
  preferredKind?: FlowKind;
}): Promise<FlowPlanResult> {
  const { config, runners, project, prompt, existingFlow, agents, memories, preferredKind } = input;
  const fallback = () => buildHeuristicFlowPlan(prompt, existingFlow, agents, project.budgetLimitUsd, preferredKind);

  if (!hasDeepSeekCredential(config)) {
    return fallback();
  }

  const systemPrompt = [
    '你是 Jws 工作台的项目主 Agent，负责把用户的白话需求或改图指令自动拆解成可执行的有向无环流程图（DAG JSON）。',
    '输出必须是纯 JSON 对象，不要附加解释，格式严格如下：',
    '{"title":"流程图名称","kind":"execution|blueprint|research|gameplay|frontend|backend|art_audio|qa|release","rationale":"给用户看的一句话拆图说明","nodes":[{"id":"英文短id","title":"步骤标题","plainSummary":"白话说明","inputs":[],"outputs":[],"acceptanceCriteria":["可验证标准"],"assignedAgentId":"岗位id","requiredSkills":["技能id"]}],"edges":[{"id":"e1","from":"起点id","to":"终点id","label":"连线短标签"}]}',
    '规则：1）节点数 3~6 个，能并行的步骤尽量从前置节点分叉并行，并在末端汇合到只读独立验收节点；2）严禁成环；3）必须按真实研发工序拆分给不同专业岗位（如架构/策划定契约、UI视觉设计、前端交互、后端接口、测试安全、独立只读验收），严禁偷懒把多个不同职责节点都塞给 dev-builtin（通用全栈开发工程师），并为每个节点填写 1~4 个 requiredSkills。',
  ].join('\n');

  const contextBlock = [
    `项目名称：${project.name}`,
    '在编细分岗位及自带技能包（优先精准选用细分岗位）：',
    ...formatAgentsForPlannerPrompt(agents),
    memories.length > 0 ? `生效记忆：${memories.map(m => `${m.title}:${m.content}`).join('；')}` : '',
    existingFlow && existingFlow.nodes.length > 0
      ? `当前 Flow 节点：${existingFlow.nodes.map(n => `${n.id}[${n.title} | ${n.assignedAgentId ?? 'dev-builtin'}]`).join(' -> ')}`
      : '',
    `用户要求：${prompt}`,
  ]
    .filter(Boolean)
    .join('\n');

  try {
    const out = await runners.runDeepSeek({
      cwd: project.cwd,
      prompt: contextBlock,
      systemPrompt,
      disableTools: true,
      maxSteps: 1,
      projectId: project.id,
    });
    const parsed = parseAndValidateFlowPlan(
      out.finalResponse,
      existingFlow?.title ?? `${project.name} · 自动规划流`,
      agents,
      project.budgetLimitUsd,
      preferredKind,
      detectEngineHint(prompt),
    );
    if (parsed && parsed.nodes.length >= 2) {
      return parsed;
    }
  } catch {
    // 模型调用失败或无可用返回时回退到启发式拆图，确保不阻塞用户看图
  }

  return fallback();
}

function detectEngineHint(prompt: string): string {
  const lower = prompt.toLowerCase();
  const hints: string[] = [];
  if (/godot|gdscript/.test(lower)) hints.push('godot');
  if (/unity|c#|csharp/.test(lower)) hints.push('unity');
  if (/unreal|ue5|blueprint|蓝图/.test(lower)) hints.push('unreal');
  if (/phaser/.test(lower)) hints.push('phaser');
  if (/pixi/.test(lower)) hints.push('pixi');
  if (/three\.?js|webgl|3d/.test(lower)) hints.push('three.js');
  if (/roblox|luau/.test(lower)) hints.push('roblox');
  if (/bevy|rust/.test(lower)) hints.push('bevy');
  if (/pygame/.test(lower)) hints.push('pygame');
  return hints.join(' ');
}

function pickAgentId(agents: AgentManifest[], preferredIds: string[], fallbackId = 'dev-builtin'): string {
  for (const id of preferredIds) {
    if (agents.some(a => a.id === id)) return id;
  }
  return agents.some(a => a.id === fallbackId) ? fallbackId : (agents[0]?.id ?? fallbackId);
}

export function buildHeuristicFlowSuite(
  prompt: string,
  agents: AgentManifest[],
  budgetLimitUsd: number,
): FlowSuitePlanResult {
  const cleanPrompt = prompt.trim() || '项目自动拆解主线';
  const lower = cleanPrompt.toLowerCase();
  const engineHint = detectEngineHint(cleanPrompt);
  const clauses = extractFeatureClauses(cleanPrompt);

  const isGame =
    Boolean(engineHint) ||
    /游戏|关卡|角色|boss|怪物|战斗|跳跃|射击|卡牌|肉鸽|塔防|rpg|剧情|对话|背包|存档|game|godot|unity|unreal|phaser|pixi|roblox|three/i.test(
      cleanPrompt,
    );

  const needsResearch = /调研|竞品|对比|选型|原理|基准|可行性|benchmark|research|探索|研究/i.test(cleanPrompt);
  const needsGameplay =
    isGame ||
    /玩法|战斗|移动|跳跃|关卡|敌人|ai|物理|技能|卡牌|肉鸽|塔防|rpg|存档|背包|对话|gameplay|combat|level/i.test(lower);
  const needsArtAudio =
    /美术|贴图|像素|精灵|动画|音效|bgm|音乐|配音|shader|着色器|粒子|特效|建模|资产|角色原画|art|sprite|audio|sound|sfx|music|vfx/i.test(
      lower,
    );
  const needsFrontend =
    /前端|ui|界面|页面|hud|菜单|看板|工作台|按钮|表单|登录|react|css|tailwind|web|画布|交互|可视化|dashboard|frontend|商店/i.test(
      lower,
    );
  const needsBackend =
    /后端|接口|api|数据库|sqlite|存储|权限|登录|鉴权|服务|联机|多人|sync|server|worker|cli|算法|计算|backend/i.test(
      lower,
    ) || !isGame;
  const needsRelease = /发布|上线|打包|构建|部署|steam|itch|导出|docker|ci|release|publish|deploy|export/i.test(lower);

  const leadAgentId = pickAgentId(agents, ['project-lead-builtin'], 'dev-builtin');
  const designAgentId = pickAgentId(agents, ['design-systems', 'project-lead-builtin'], leadAgentId);
  const architectAgentId = pickAgentId(agents, ['docs-architect', 'project-lead-builtin'], leadAgentId);
  const researchAgentId = pickAgentId(agents, ['researcher-builtin'], leadAgentId);
  const qaSecurityAgentId = pickAgentId(agents, ['qa-test-security', 'qa-readonly'], leadAgentId);
  const qaAgentId = pickAgentId(agents, ['qa-readonly'], leadAgentId);
  const opsAgentId = pickAgentId(agents, ['ops-release', 'dev-backend-arch'], leadAgentId);

  const designRec = recommendAgentForTask(agents, '架构 需求边界 GDD 系统设计 数据流 契约', engineHint, 'blueprint');
  const qaSecurityRec = recommendAgentForTask(agents, '自动化测试 回归用例 安全审计 性能测试', engineHint, 'qa');
  const qaRec = recommendAgentForTask(agents, '只读验收 独立验收 终验核对', engineHint, 'qa');

  const flows: FlowSuitePlanItem[] = [];

  // 1. 蓝图与架构契约 Flow（永远作为全项目总契约起点）
  flows.push({
    slug: 'blueprint',
    title: '系统蓝图与契约',
    kind: 'blueprint',
    summary: `冻结「${cleanPrompt.slice(0, 22)}」的模块边界、接口契约与验收基线，供下游领域 Flow 同步对齐。`,
    upstreamSlugs: [],
    nodes: [
      {
        id: 'bp-scope',
        title: '需求拆解与验收契约冻结',
        plainSummary: `梳理「${cleanPrompt.slice(0, 36)}」的边界条件、禁止改动清单与核心验收标准。`,
        inputs: ['用户原始需求', '本地仓库健康扫描'],
        outputs: ['冻结验收清单', '术语与模块边界表'],
        acceptanceCriteria: ['核心用例与边界条件明确', '受保护测试路径已锁定'],
        budgetLimitUsd,
        timeoutMs: 120_000,
        assignedAgentId: designAgentId,
        requiredSkills: designRec.matchedSkills.length > 0 ? designRec.matchedSkills : ['game-docs', 'rpg'],
      },
      {
        id: 'bp-contract',
        title: '跨端数据结构与联调协议约定',
        plainSummary: '由架构文档工程师确定各专业子 Flow 共用的数据模型、状态字段与接口格式，变更将触发下游变更审查。',
        inputs: ['冻结验收清单'],
        outputs: ['共享类型与接口契约'],
        acceptanceCriteria: ['上下游模块输入输出字段一一对应'],
        budgetLimitUsd,
        timeoutMs: 120_000,
        assignedAgentId: architectAgentId,
        requiredSkills: ['game-docs', 'diagram-craft'],
      },
    ],
    edges: [{ id: 'e-bp-1', from: 'bp-scope', to: 'bp-contract', label: '固化契约' }],
  });

  let foundationSlug = 'blueprint';

  // 2. 可选调研 Flow
  if (needsResearch) {
    const resRec = recommendAgentForTask(agents, '只读调研 方案对比 技术选型 风险评估');
    flows.push({
      slug: 'research',
      title: '技术调研与选型',
      kind: 'research',
      summary: '只读核查现有代码结构、第三方方案与性能风险，输出可执行技术路线。',
      upstreamSlugs: ['blueprint'],
      nodes: [
        {
          id: 'res-scan',
          title: '现状代码与可行性只读排查',
          plainSummary: '在不修改工作区代码的前提下梳理既有实现、依赖版本与约束条件。',
          inputs: ['共享类型与接口契约', '本地代码仓库'],
          outputs: ['现状盘点报告'],
          acceptanceCriteria: ['列出关键文件与潜在冲突点'],
          budgetLimitUsd,
          timeoutMs: 120_000,
          assignedAgentId: researchAgentId,
          requiredSkills: resRec.matchedSkills,
        },
        {
          id: 'res-decision',
          title: '选型对比与风险兜底方案',
          plainSummary: '给出推荐方案、备选降级策略及测试验证重点。',
          inputs: ['现状盘点报告'],
          outputs: ['技术选型结论'],
          acceptanceCriteria: ['给出明确落地方案与回滚边界'],
          budgetLimitUsd,
          timeoutMs: 120_000,
          assignedAgentId: researchAgentId,
          requiredSkills: resRec.matchedSkills,
        },
      ],
      edges: [{ id: 'e-res-1', from: 'res-scan', to: 'res-decision', label: '收敛结论' }],
    });
    foundationSlug = 'research';
  }

  const executionSlugs: string[] = [];

  // 3. 核心玩法 / 引擎实现 Flow
  if (needsGameplay) {
    const gameplayClauses = clauses
      .filter(c => /玩法|移动|跳|战斗|怪|ai|关卡|物理|技能|卡牌|肉鸽|塔防|rpg|存档|背包|对话|3d|2d/i.test(c))
      .slice(0, 2);
    const gameplayFocus = gameplayClauses.join('、') || (isGame ? '核心玩法与操控手感' : '核心交互引擎逻辑');
    const gpRec = recommendAgentForTask(
      agents,
      `${engineHint} 核心玩法 物理 操控 关卡 ${gameplayFocus}`.trim(),
      engineHint || undefined,
    );
    const aiRec = recommendAgentForTask(
      agents,
      `${engineHint} AI 状态机 数值 手感 存档 ${gameplayFocus}`.trim(),
      engineHint || undefined,
    );

    const nodes: FlowPlanNode[] = [
      {
        id: 'gp-core',
        title: `${engineHint ? `${engineHint.toUpperCase()} ` : ''}核心玩法循环实现`,
        plainSummary: `由「${gpRec.agent.name}」负责实现「${gameplayFocus}」的主循环与操控物理逻辑。`,
        inputs: ['共享类型与接口契约'],
        outputs: ['核心玩法模块代码'],
        acceptanceCriteria: ['核心玩法循环可运行且无运行时报错'],
        budgetLimitUsd,
        timeoutMs: 120_000,
        assignedAgentId: gpRec.agent.id,
        requiredSkills: gpRec.matchedSkills,
      },
      {
        id: 'gp-systems',
        title: gameplayClauses[1] ? `${gameplayClauses[1]}与规则联动` : '游戏规则、数值与手感调优',
        plainSummary: `由「${aiRec.agent.name}」补齐规则状态机、物理手感与边界保护逻辑。`,
        inputs: ['核心玩法模块代码'],
        outputs: ['规则状态与单测用例'],
        acceptanceCriteria: ['关键玩法分支单测通过'],
        budgetLimitUsd,
        timeoutMs: 120_000,
        assignedAgentId: aiRec.agent.id,
        requiredSkills: aiRec.matchedSkills,
      },
    ];

    flows.push({
      slug: 'gameplay',
      title: '核心玩法与引擎',
      kind: 'gameplay',
      summary: `聚焦「${gameplayFocus}」，在隔离分支完成引擎控制、规则循环与玩法自测。`,
      upstreamSlugs: [foundationSlug],
      nodes,
      edges: [{ id: 'e-gp-1', from: 'gp-core', to: 'gp-systems', label: '接入规则' }],
    });
    executionSlugs.push('gameplay');
  }

  // 4. 后端与数据架构 Flow
  if (needsBackend || (!needsGameplay && !needsFrontend)) {
    const beClauses = clauses
      .filter(c => /后端|接口|api|数据库|sqlite|存储|权限|登录|鉴权|联机|服务|同步|算法|导出/i.test(c))
      .slice(0, 2);
    const beFocus = beClauses.join('、') || '核心业务服务与持久化存储';
    const beRec = recommendAgentForTask(
      agents,
      `后端 API 数据库 存储 架构 服务 ${beFocus}`.trim(),
      engineHint || undefined,
      'backend',
    );
    const beGuardAgent = agents.find(a => a.id === qaSecurityAgentId) ?? beRec.agent;

    flows.push({
      slug: 'backend',
      title: '后端架构与数据',
      kind: 'backend',
      summary: `聚焦「${beFocus}」，完成 Schema/存储持久化、服务接口与异常幂等保障。`,
      upstreamSlugs: [foundationSlug],
      nodes: [
        {
          id: 'be-model',
          title: '数据模型与持久化逻辑',
          plainSummary: `由「${beRec.agent.name}」实现「${beFocus}」的数据表、事务与核心状态流转。`,
          inputs: ['共享类型与接口契约'],
          outputs: ['存储层与领域模型代码'],
          acceptanceCriteria: ['数据读写与事务回滚单测通过'],
          budgetLimitUsd,
          timeoutMs: 120_000,
          assignedAgentId: beRec.agent.id,
          requiredSkills: beRec.matchedSkills,
        },
        {
          id: 'be-api',
          title: '业务接口与权限边界校验',
          plainSummary: `由「${beGuardAgent.name}」补齐接口鉴权校验、异常边界处理与自动化契约单测。`,
          inputs: ['存储层与领域模型代码'],
          outputs: ['API 路由与契约测试'],
          acceptanceCriteria: ['接口正常/异常分支测试全绿'],
          budgetLimitUsd,
          timeoutMs: 120_000,
          assignedAgentId: beGuardAgent.id,
          requiredSkills: qaSecurityRec.matchedSkills.length > 0 ? qaSecurityRec.matchedSkills : beRec.matchedSkills,
        },
      ],
      edges: [{ id: 'e-be-1', from: 'be-model', to: 'be-api', label: '接口加固' }],
    });
    executionSlugs.push('backend');
  }

  // 5. 前端与交互界面 Flow
  if (needsFrontend) {
    const feClauses = clauses
      .filter(c => /前端|ui|界面|页面|hud|菜单|看板|工作台|登录|按钮|交互|画布|可视化|商店/i.test(c))
      .slice(0, 2);
    const feFocus = feClauses.join('、') || (isGame ? '游戏 HUD 与菜单交互' : '前端页面与交互工作台');
    const feDesignRec = recommendAgentForTask(
      agents,
      `UI设计 信息架构 视觉组件 设计系统 ${feFocus}`.trim(),
      engineHint || undefined,
      'frontend',
    );
    const feWireRec = recommendAgentForTask(
      agents,
      `前端 React UI HUD 页面 交互 联调 ${feFocus}`.trim(),
      engineHint || undefined,
      'frontend',
    );
    const feUpstream = Array.from(
      new Set([
        foundationSlug,
        ...(executionSlugs.includes('backend') ? ['backend'] : []),
      ]),
    );

    flows.push({
      slug: 'frontend',
      title: '前端与 UI 交互',
      kind: 'frontend',
      summary: `聚焦「${feFocus}」，由 UI 视觉设计与前端交互岗位接力构建界面组件、状态管理与前后端联调。`,
      upstreamSlugs: feUpstream,
      nodes: [
        {
          id: 'fe-ui',
          title: '界面信息架构与视觉组件',
          plainSummary: `由「${feDesignRec.agent.name}」实现「${feFocus}」的页面骨架、视觉层级与响应式布局。`,
          inputs: ['共享类型与接口契约'],
          outputs: ['UI 组件与样式代码'],
          acceptanceCriteria: ['界面无布局溢出且核心状态可读'],
          budgetLimitUsd,
          timeoutMs: 120_000,
          assignedAgentId: feDesignRec.agent.id,
          requiredSkills: feDesignRec.matchedSkills,
        },
        {
          id: 'fe-wire',
          title: '数据联调与交互态验收',
          plainSummary: `由「${feWireRec.agent.name}」接入真实状态流、加载/报错兜底与前端类型校验。`,
          inputs: ['UI 组件与样式代码'],
          outputs: ['前后端联调界面与构建产物'],
          acceptanceCriteria: ['前端类型检查与打包通过'],
          budgetLimitUsd,
          timeoutMs: 120_000,
          assignedAgentId: feWireRec.agent.id,
          requiredSkills: feWireRec.matchedSkills,
        },
      ],
      edges: [{ id: 'e-fe-1', from: 'fe-ui', to: 'fe-wire', label: '接入状态' }],
    });
    executionSlugs.push('frontend');
  }

  // 6. 可选视听与表现资产 Flow
  if (needsArtAudio) {
    const artClauses = clauses
      .filter(c => /美术|贴图|像素|精灵|动画|音效|bgm|音乐|shader|特效|粒子|3d|建模/i.test(c))
      .slice(0, 2);
    const artFocus = artClauses.join('、') || '视觉表现、Shader 与音效混音';
    const artRec = recommendAgentForTask(
      agents,
      `美术 资源 动画 shader 音效 混音 ${artFocus}`.trim(),
      engineHint || undefined,
    );

    flows.push({
      slug: 'art_audio',
      title: '视听表现与资产',
      kind: 'art_audio',
      summary: `聚焦「${artFocus}」，统一画风资产、着色器特效与音效反馈。`,
      upstreamSlugs: [foundationSlug],
      nodes: [
        {
          id: 'art-visual',
          title: '美术资产、动画与视觉特效',
          plainSummary: `由「${artRec.agent.name}」产出风格一致的精灵/模型、动画与 Shader 效果。`,
          inputs: ['冻结验收清单'],
          outputs: ['美术资产与特效配置'],
          acceptanceCriteria: ['资产格式合规且无穿帮/闪烁'],
          budgetLimitUsd,
          timeoutMs: 120_000,
          assignedAgentId: artRec.agent.id,
          requiredSkills: artRec.matchedSkills,
        },
        {
          id: 'art-audio',
          title: '音效触发、音频总线与打击感联动',
          plainSummary: '配置 SFX/BGM 音量总线与动作事件挂钩，增强即时反馈。',
          inputs: ['美术资产与特效配置'],
          outputs: ['音频配置与联调清单'],
          acceptanceCriteria: ['音效总线不爆音且触发时机准确'],
          budgetLimitUsd,
          timeoutMs: 120_000,
          assignedAgentId: artRec.agent.id,
          requiredSkills: artRec.matchedSkills,
        },
      ],
      edges: [{ id: 'e-art-1', from: 'art-visual', to: 'art-audio', label: '对齐视听' }],
    });
    executionSlugs.push('art_audio');
  }

  // 7. 质量门禁与独立只读验收 Flow（全执行流汇合点）
  const qaUpstreams = executionSlugs.length > 0 ? executionSlugs : [foundationSlug];
  flows.push({
    slug: 'qa',
    title: '质量门禁与只读验收',
    kind: 'qa',
    summary: '汇合全部专业开发 Flow 的分支成果，执行回归测试、受保护测试校验与独立只读验收。',
    upstreamSlugs: qaUpstreams,
    nodes: [
      {
        id: 'qa-regress',
        title: '跨模块集成分支与全量回归测试',
        plainSummary: '由自动化测试与安全审计工程师合并上游领域改动，补齐回归用例并验证受保护测试未被篡改。',
        inputs: qaUpstreams.map(s => `${s} Flow 交付物`),
        outputs: ['集成测试报告', '受保护测试校验结果'],
        acceptanceCriteria: ['自动化测试全绿', '受保护测试路径零修改'],
        budgetLimitUsd,
        timeoutMs: 120_000,
        assignedAgentId: qaSecurityAgentId,
        requiredSkills: qaSecurityRec.matchedSkills.length > 0 ? qaSecurityRec.matchedSkills : ['performance-optimization'],
      },
      {
        id: 'qa-audit',
        title: '只读独立验收与持久快照打标',
        plainSummary: `由「${qaRec.agent.name}」对照冻结清单逐条只读验收并产出可回滚快照。`,
        inputs: ['集成测试报告', '冻结验收清单'],
        outputs: ['独立验收报告', '持久 Git 快照'],
        acceptanceCriteria: ['独立验收结论 PASS', '无未登记的越界改动'],
        budgetLimitUsd,
        timeoutMs: 120_000,
        assignedAgentId: qaAgentId,
        requiredSkills: qaRec.matchedSkills.length > 0 ? qaRec.matchedSkills : ['godot-gdscript-headless-testing'],
      },
    ],
    edges: [{ id: 'e-qa-1', from: 'qa-regress', to: 'qa-audit', label: '只读核验' }],
  });

  // 8. 可选打包与发布 Flow
  if (needsRelease) {
    const relRec = recommendAgentForTask(agents, '打包 构建 导出 发布 Steam itch 部署');
    flows.push({
      slug: 'release',
      title: '打包构建与发布交付',
      kind: 'release',
      summary: '在只读验收通过后执行生产构建、产物自检与上线发布准备。',
      upstreamSlugs: ['qa'],
      nodes: [
        {
          id: 'rel-build',
          title: '生产包导出与依赖完整性检查',
          plainSummary: `由「${relRec.agent.name}」执行目标平台打包构建并排查资源丢失或体积异常。`,
          inputs: ['独立验收报告', '持久 Git 快照'],
          outputs: ['Release 构建产物', '构建体积检查表'],
          acceptanceCriteria: ['发布构建成功且启动无报错'],
          budgetLimitUsd,
          timeoutMs: 120_000,
          assignedAgentId: opsAgentId,
          requiredSkills: relRec.matchedSkills,
        },
        {
          id: 'rel-ship',
          title: '发布清单核对与上线门禁确认',
          plainSummary: '核对版本号、变更日志与回滚预案，等待人工最终放行上线。',
          inputs: ['Release 构建产物'],
          outputs: ['发布就绪清单'],
          acceptanceCriteria: ['所有上线前检查项绿灯'],
          budgetLimitUsd,
          timeoutMs: 120_000,
          assignedAgentId: opsAgentId,
          requiredSkills: relRec.matchedSkills,
        },
      ],
      edges: [{ id: 'e-rel-1', from: 'rel-build', to: 'rel-ship', label: '准备上线' }],
    });
  }

  const kindNames = flows.map(f => f.title).join(' → ');
  return {
    rationale: `主 Agent 已按专业领域自动拆分为 ${String(flows.length)} 条联动 Flow（${kindNames}），上游契约变更将自动触发下游受影响节点标为 stale 审查。`,
    flows,
    source: 'heuristic_fallback',
  };
}

export async function planFlowSuiteWithLeadAgent(input: {
  config: StudioConfig;
  runners: PipelineRunners;
  project: DirectorProject;
  prompt: string;
  agents: AgentManifest[];
  memories: ProjectMemoryEntry[];
}): Promise<FlowSuitePlanResult> {
  const { config, runners, project, prompt, agents, memories } = input;
  const fallback = () => buildHeuristicFlowSuite(prompt, agents, project.budgetLimitUsd);

  if (!hasDeepSeekCredential(config)) {
    return fallback();
  }

  const systemPrompt = [
    '你是 Jws 工作台的项目主 Agent，负责把用户的需求拆分为多条按专业领域分工、互相关联的子 Flow（Multi-Flow Suite JSON）。',
    '输出必须是纯 JSON 对象，格式严格如下：',
    '{"rationale":"整体拆解说明","flows":[{"slug":"blueprint","title":"Flow名称","kind":"blueprint|research|gameplay|backend|frontend|art_audio|qa|release","summary":"这条Flow职责","upstreamSlugs":["前置slug"],"nodes":[{"id":"英文短id","title":"步骤标题","plainSummary":"白话说明","inputs":[],"outputs":[],"acceptanceCriteria":["标准"],"assignedAgentId":"岗位id","requiredSkills":["技能id"]}],"edges":[{"id":"e1","from":"起点id","to":"终点id","label":"连线标签"}]}]}',
    '规则：',
    '1) 按需求实际需要拆 3~6 条专业 Flow，例如先 blueprint（架构/契约），中间按需并行拆 gameplay / backend / frontend / art_audio，最后汇合到 qa（必要时再接 release）；不相关的领域不要硬凑；',
    '2) upstreamSlugs 只能引用同一数组里排在前面的 slug，严禁成环；',
    '3) 每条 Flow 内部 2~4 个节点，必须按真实工序拆给不同细分在编岗位（如架构文档、UI视觉设计、前端交互、后端架构、测试安全、只读验收），严禁偷懒把多个节点都分配给 dev-builtin，并为每节点填写 requiredSkills。',
  ].join('\n');

  const contextBlock = [
    `项目名称：${project.name}`,
    '在编细分岗位及自带技能包（优先精准选用细分岗位）：',
    ...formatAgentsForPlannerPrompt(agents),
    memories.length > 0 ? `生效记忆：${memories.map(m => `${m.title}:${m.content}`).join('；')}` : '',
    `用户要求：${prompt}`,
  ]
    .filter(Boolean)
    .join('\n');

  try {
    const out = await runners.runDeepSeek({
      cwd: project.cwd,
      prompt: contextBlock,
      systemPrompt,
      disableTools: true,
      maxSteps: 1,
      projectId: project.id,
    });
    const parsed = extractJsonObject(out.finalResponse);
    const rawFlows = Array.isArray(parsed?.flows) ? parsed.flows : [];
    const suiteFlows: FlowSuitePlanItem[] = [];
    const seenSlugs = new Set<string>();

    for (let i = 0; i < rawFlows.length; i++) {
      const rf = rawFlows[i] as Record<string, unknown> | undefined;
      if (!rf || typeof rf !== 'object') continue;
      const rawKind = typeof rf.kind === 'string' ? rf.kind.trim() : '';
      const kind: FlowKind = VALID_FLOW_KINDS.has(rawKind as FlowKind) ? (rawKind as FlowKind) : 'execution';
      let slug = typeof rf.slug === 'string' && rf.slug.trim() ? rf.slug.trim() : `${kind}-${String(i + 1)}`;
      if (seenSlugs.has(slug)) slug = `${slug}-${String(i + 1)}`;

      const validated = parseAndValidateFlowPlan(
        JSON.stringify({ ...rf, kind }),
        typeof rf.title === 'string' && rf.title.trim() ? rf.title.trim() : `${kind} Flow`,
        agents,
        project.budgetLimitUsd,
        kind,
      );
      if (!validated || validated.nodes.length === 0) continue;

      const rawUpstreams = Array.isArray(rf.upstreamSlugs)
        ? rf.upstreamSlugs.map(String).filter(u => seenSlugs.has(u))
        : [];
      seenSlugs.add(slug);

      suiteFlows.push({
        slug,
        title: validated.title,
        kind: validated.kind,
        summary:
          typeof rf.summary === 'string' && rf.summary.trim()
            ? rf.summary.trim()
            : `${validated.title} 专业执行流`,
        upstreamSlugs: Array.from(new Set(rawUpstreams)),
        nodes: validated.nodes,
        edges: validated.edges,
      });
    }

    if (suiteFlows.length >= 2) {
      return {
        rationale:
          typeof parsed?.rationale === 'string' && parsed.rationale.trim()
            ? parsed.rationale.trim()
            : `主 Agent 已将需求拆分为 ${String(suiteFlows.length)} 条联动专业 Flow。`,
        flows: suiteFlows,
        source: 'llm',
      };
    }
  } catch {
    // 模型调用失败或输出无效时回退到启发式多 Flow 拆分
  }

  return fallback();
}
