import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join, resolve, sep } from 'node:path';
import { createWorkspaceDirectory, isAllowedProjectPath } from './config.ts';
import type { DevAgent, StudioConfig } from './config.ts';
import { captureGitBaseline, collectWorkspaceDiff, commitAndPush, hashPaths, listChangedPaths } from './git.ts';
import type { DeepSeekRunRequest, DeepSeekRunOutput, PipelineRunners } from './runners.ts';
import { AgentPluginFactory } from './agent-plugins.ts';
import { DshPluginRuntime } from './dsh-plugins.ts';
import { AgentInteractionService } from './agent-interaction.ts';
import { createIsolatedProjectToolRegistry } from './local-agents-mcp.ts';
import {
  buildLocalAgentSystemPrompt,
  discoverLocalProjectAgents,
  inspectLocalProjectAgent,
  matchLocalProjectAgentIntents,
} from './local-project-agents.ts';
import { TrafficBudgetError, TrafficGuard, type TrafficBudgetConfig, type TrafficSummary } from './traffic.ts';
import { DomainRegistry, type CommandRoutingPlan, type DomainPackSpec } from './domains/index.ts';
import { DomainOrchestrator, type OrchestratedRun } from './orchestrator.ts';
import { SelfTuner, type TunerPolicy } from './tuner.ts';
import { ProjectManagerService } from './project-manager.ts';
import { ProjectWorkItemService, projectWorkSourceText } from './project-work-items.ts';
import { ProjectMilestoneService } from './project-milestones.ts';
import { ProjectTimeService } from './project-time.ts';
import { catalogEntryForDirectory, readProjectCatalog } from './project-catalog.ts';
import type { ProjectCatalogSyncResult, ProjectWorkItemView } from '../shared/project-manager.ts';
import { KnowledgeBrainService } from '../../hub/src/brain/service.ts';
import type { BrainLike } from './brain-client.ts';
import type {
  ArtifactMeta,
  AttachedDocument,
  AutoAdvanceConfig,
  InterruptKind,
  PipelineThread,
  ReferencedHubItem,
  ReviewDecision,
  RoundSnapshot,
  StageId,
  StageRecord,
  StudioProject,
  ThreadContextSummary,
  ThreadMessage,
  ThreadMode,
  WorkspaceDiff,
} from './types.ts';
import type { LiveWorkspaceMonitor } from './watcher.ts';
import { devStageIdOf, isDevStageId } from './dev-stage.ts';
import { DEEPSEEK_MODELS, normalizeDeepSeekModel, resolveDeepSeekModel, type DeepSeekModelId } from '../shared/models.ts';
export { DEEPSEEK_MODELS, isDeepSeekModel, normalizeDeepSeekModel } from '../shared/models.ts';
export type { DeepSeekModelId } from '../shared/models.ts';

const DEFAULT_AUTO_ADVANCE: AutoAdvanceConfig = {
  enabled: true,
  maxAutoRounds: 5,
  maxStagnantRounds: 2,
};

/**
 * 单次继承时最多向上总结的母会话层数（软上限）。
 * 会话树本身不限层级；超过该层数的更早祖先不会被静默丢弃，
 * 而是在注入的上下文中显式声明"已省略 N 层"，前端记忆条同样会展示。
 */
export const MAX_INHERITED_ANCESTOR_DEPTH = 12;

function resolveAutoAdvance(mode: ThreadMode, input?: boolean | Partial<AutoAdvanceConfig>): AutoAdvanceConfig {
  if (mode === 'chat') {
    return { enabled: false, maxAutoRounds: 1, maxStagnantRounds: 1 };
  }
  if (typeof input === 'boolean') {
    return { ...DEFAULT_AUTO_ADVANCE, enabled: input };
  }
  const maxAutoRounds = typeof input?.maxAutoRounds === 'number' && Number.isFinite(input.maxAutoRounds)
    ? Math.max(1, Math.min(20, Math.floor(input.maxAutoRounds)))
    : DEFAULT_AUTO_ADVANCE.maxAutoRounds;
  const maxStagnantRounds = typeof input?.maxStagnantRounds === 'number' && Number.isFinite(input.maxStagnantRounds)
    ? Math.max(1, Math.min(10, Math.floor(input.maxStagnantRounds)))
    : DEFAULT_AUTO_ADVANCE.maxStagnantRounds;
  const tokenBudget = typeof input?.tokenBudget === 'number' && Number.isFinite(input.tokenBudget) && input.tokenBudget >= 1000
    ? Math.floor(input.tokenBudget)
    : undefined;
  return {
    enabled: input?.enabled ?? DEFAULT_AUTO_ADVANCE.enabled,
    maxAutoRounds,
    maxStagnantRounds,
    ...(tokenBudget !== undefined ? { tokenBudget } : {}),
  };
}

function reviewFingerprint(text: string): string {
  const normalized = text
    .toLowerCase()
    .replace(/\bdecision\s*[:：]\s*(pass|rework)\b/gu, '')
    .replace(/[\s\p{P}\p{S}]+/gu, ' ')
    .trim()
    .slice(0, 600);
  return createHash('sha256').update(normalized).digest('hex').slice(0, 16);
}

function atomicWriteJson(targetPath: string, data: unknown): void {
  mkdirSync(resolve(targetPath, '..'), { recursive: true });
  const tmp = `${targetPath}.${randomUUID()}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
  renameSync(tmp, targetPath);
}

/**
 * 解析验收结论。
 *
 * 只接受“最后一条非空行”上的明确判定标记，避免正文中的示例（例如提示词里
 * 引用的 `DECISION: PASS`）被误判为真实结论。无标记、标记冲突或标记不在
 * 最后一行时一律返回 UNKNOWN，由调用方按未通过处理。
 */
const DECISION_LINE = /^(?:\*\*|__|#{1,6}\s*)?(?:DECISION|验收结论)\s*[:：]\s*(PASS|REWORK|通过|不通过|返工)(?:\*\*|__)?$/iu;

function validateRequestedModel(value: unknown): DeepSeekModelId {
  const model = resolveDeepSeekModel(value);
  if (!model) throw new StudioError(400, '不支持的模型：' + String(value) + '，可选：' + DEEPSEEK_MODELS.join(' / '));
  return model;
}

function normalizeDecisionToken(token: string): ReviewDecision {
  const val = token.toUpperCase();
  if (val === 'PASS' || token === '通过') return 'PASS';
  if (val === 'REWORK' || token === '不通过' || token === '返工') return 'REWORK';
  return 'UNKNOWN';
}

export function parseReviewDecision(raw: string): ReviewDecision {
  const lines = raw.split(/\r?\n/u).map(line => line.trim()).filter(Boolean);
  const last = lines.at(-1);
  if (!last) return 'UNKNOWN';
  // 严格锚定整行：只允许可选 Markdown 包裹与首尾空白。
  // 出现附带说明（如 `DECISION: PASS（示例）`）或冲突标记（`DECISION: PASS 或 DECISION: REWORK`）一律视为无结论。
  const matched = DECISION_LINE.exec(last);
  if (!matched?.[1]) return 'UNKNOWN';
  return normalizeDecisionToken(matched[1]);
}

/** 保存上一轮执行快照，供 sendMessage 重置状态后的规划阶段续接使用。 */
export function captureRoundSnapshot(thread: PipelineThread): RoundSnapshot {
  const lastOf = (stageId: StageId): string | null =>
    [...thread.artifacts].reverse().find(a => a.stageId === stageId)?.name ?? null;
  return {
    round: thread.round,
    status: thread.status,
    lastError: thread.lastError,
    pauseReason: thread.pauseReason ?? null,
    interruptKind: thread.interruptKind ?? null,
    currentStage: thread.currentStage ?? null,
    stages: thread.stages.map(s => ({
      id: s.id,
      actor: s.actor,
      title: s.title,
      status: s.status,
      ...(s.decision ? { decision: s.decision } : {}),
      summary: s.summary,
    })),
    planArtifact: lastOf('codex_plan'),
    devArtifact: lastOf(devStageIdOf(thread.stages)),
    reviewArtifact: lastOf('antigravity_review'),
    capturedAt: Date.now(),
  };
}

const RESUME_CONTEXT_LIMIT = 4000;

function clipText(text: string, limit = RESUME_CONTEXT_LIMIT): string {
  const trimmed = text.trim();
  if (trimmed.length <= limit) return trimmed;
  return `${trimmed.slice(0, limit)}\n…（内容已截断，共 ${trimmed.length} 字符）`;
}

/**
 * 构建同线程续接上下文：把上一轮的真实目标、阶段状态、中断原因和已有计划
 * 交给规划阶段，避免“继续 work”这类补充指令丢失上下文。
 * 明确标注来源，并声明以最新用户要求为准。
 */
export function buildThreadResumeContext(
  thread: PipelineThread,
  currentRound: number,
  readArtifact?: (name: string) => string,
): string {
  const priorMessages = thread.messages.filter(m => m.role === 'user' && m.kind === 'text');
  const priorUserTexts = priorMessages.slice(0, -1).map(m => m.text.trim()).filter(Boolean);
  const lastUserText = priorMessages.at(-1)?.text.trim() ?? '';

  // 优先使用 sendMessage 重置前保存的快照：此时 thread.stages / lastError 已被清空。
  const snapshot = thread.lastRoundSnapshot ?? null;
  const stageSource = snapshot
    ? snapshot.stages.map(s => ({ actor: s.actor, title: s.title, status: s.status, decision: s.decision, summary: s.summary }))
    : thread.stages
      .filter(s => s.status !== 'pending')
      .map(s => ({ actor: s.actor, title: s.title, status: s.status, decision: s.decision, summary: s.summary }));
  const stageLines = stageSource
    .map(s => `- ${s.actor} / ${s.title}：${s.status}${s.decision ? `（判定 ${s.decision}）` : ''}${s.summary ? ` — ${clipText(s.summary, 300)}` : ''}`);

  const lastPlan = [...thread.artifacts].reverse().find(a => a.stageId === 'codex_plan');
  const lastDev = [...thread.artifacts].reverse().find(a => isDevStageId(a.stageId));
  const lastReview = [...thread.artifacts].reverse().find(a => a.stageId === 'antigravity_review');

  const readClipped = (name: string | null | undefined, limit: number): string => {
    if (!name || !readArtifact) return '';
    try {
      return clipText(readArtifact(name), limit);
    } catch {
      return '';
    }
  };
  const planBody = readClipped(lastPlan?.name, 3000);
  const devBody = readClipped(lastDev?.name, 2000);
  const reviewBody = readClipped(lastReview?.name, 1500);

  const pauseReason = snapshot?.pauseReason ?? thread.pauseReason ?? null;
  const lastError = snapshot?.lastError ?? thread.lastError ?? null;
  const interruptKind = snapshot?.interruptKind ?? thread.interruptKind ?? null;

  const sections = [
    '## 同线程续接上下文（来源：本线程历史记录，仅供理解上下文）',
    `- 线程标题：${thread.title}`,
    `- 当前轮次：第 ${currentRound} 轮；线程状态：${snapshot?.status ?? thread.status}`,
    priorUserTexts.length ? `- 历史用户目标：\n${priorUserTexts.map(t => `  - ${clipText(t, 600)}`).join('\n')}` : '',
    lastUserText ? `- 最新用户补充（以此为准）：${clipText(lastUserText, 800)}` : '',
    stageLines.length ? `- 上一轮阶段状态：\n${stageLines.join('\n')}` : '',
    interruptKind ? `- 上一轮中断类型：${interruptKind}` : '',
    pauseReason ? `- 中断/挂起原因：${clipText(pauseReason, 600)}` : '',
    lastError ? `- 最近错误：${clipText(lastError, 600)}` : '',
    lastPlan ? `- 已有计划产物：${lastPlan.name}` : '',
    planBody ? `\n### 已有计划正文（截断展示）\n${planBody}` : '',
    lastDev ? `- 已有开发产物：${lastDev.name}` : '',
    devBody ? `\n### 已有开发结果正文（截断展示）\n${devBody}` : '',
    reviewBody ? `\n### 上一轮验收意见正文（截断展示）\n${reviewBody}` : '',
    '若最新用户补充与历史目标冲突，以最新用户补充为准；若用户要求“继续”，请先核对上一轮未完成事项再制定计划。',
  ].filter(Boolean);

  return sections.join('\n');
}

export function buildStages(mode: ThreadMode, traeReview = false, devAgent: DevAgent = 'deepseek'): StageRecord[] {
  if (mode === 'chat') return [];
  if (mode === 'autopilot') {
    return [
      { id: 'autopilot_decompose', actor: 'DeepSeek', title: '自动拆解任务树', status: 'pending', startedAt: null, finishedAt: null, summary: '', artifactName: null },
    ];
  }
  const devStage: StageRecord = devAgent === 'trae'
    ? { id: 'trae_dev', actor: 'Trae', title: '工作区开发实现（Trae Agent）', status: 'pending', startedAt: null, finishedAt: null, summary: '', artifactName: null }
    : { id: 'deepseek_dev', actor: 'DeepSeek', title: '工作区开发实现', status: 'pending', startedAt: null, finishedAt: null, summary: '', artifactName: null };
  const base: StageRecord[] = [
    { id: 'codex_plan', actor: 'Codex', title: '读取任务与形成计划', status: 'pending', startedAt: null, finishedAt: null, summary: '', artifactName: null },
    devStage,
    { id: 'antigravity_review', actor: 'Antigravity', title: '独立代码验收', status: 'pending', startedAt: null, finishedAt: null, summary: '', artifactName: null },
  ];
  if (traeReview) {
    base.push({ id: 'trae_review', actor: 'Trae', title: 'Trae Agent 独立复核', status: 'pending', startedAt: null, finishedAt: null, summary: '', artifactName: null });
  }
  if (mode === 'major') {
    base.push({ id: 'codex_review', actor: 'Codex', title: '重大变更双重复核', status: 'pending', startedAt: null, finishedAt: null, summary: '', artifactName: null });
  }
  return base;
}

interface DecomposedTaskSpec {
  title: string;
  goal: string;
}

function parseDecomposedPlan(raw: string, requirementText: string): { overview: string; tasks: DecomposedTaskSpec[] } {
  const cleaned = raw.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/iu.exec(cleaned)?.[1] ?? cleaned;
  const startIdx = fenced.indexOf('{');
  const endIdx = fenced.lastIndexOf('}');
  if (startIdx >= 0 && endIdx > startIdx) {
    try {
      const parsed = JSON.parse(fenced.slice(startIdx, endIdx + 1)) as {
        overview?: unknown;
        tasks?: Array<{ title?: unknown; goal?: unknown }>;
      };
      if (Array.isArray(parsed.tasks) && parsed.tasks.length >= 2) {
        const tasks = parsed.tasks
          .slice(0, 5)
          .map((item, idx) => ({
            title: typeof item?.title === 'string' && item.title.trim() ? item.title.trim().slice(0, 48) : `阶段 ${idx + 1}`,
            goal: typeof item?.goal === 'string' && item.goal.trim() ? item.goal.trim() : requirementText,
          }));
        const overview = typeof parsed.overview === 'string' && parsed.overview.trim()
          ? parsed.overview.trim()
          : `围绕目标「${requirementText.slice(0, 40)}」拆分为 ${tasks.length} 个递进交付步骤。`;
        return { overview, tasks };
      }
    } catch { /* fall through to deterministic fallback */ }
  }
  return {
    overview: `围绕目标「${requirementText.slice(0, 48)}」分 3 步从零构建并点亮演示。`,
    tasks: [
      {
        title: '1. 架构设计与基础骨架',
        goal: `明确项目架构（写入 README.md）并搭出可直接在浏览器打开的初始骨架页面（例如 index.html）：\n${requirementText}`,
      },
      {
        title: '2. 核心功能与交互实现',
        goal: `基于已有骨架完整实现核心业务逻辑、交互状态与界面视觉细节：\n${requirementText}`,
      },
      {
        title: '3. 联调校验与产品演示打磨',
        goal: '检查所有生成文件、补全边界细节与视觉润色，如有可执行检查命令请运行验证并总结交付成果。',
      },
    ],
  };
}

function formatDiffForPrompt(diff: WorkspaceDiff): string {
  if (!diff.isGitRepo) return '（当前目录非 Git 仓库，无 git diff）';
  if (diff.files.length === 0) return '（工作区当前无未提交代码改动）';
  const sections: string[] = [
    `分支: ${diff.branch ?? 'HEAD'} | 本次展示 ${diff.files.length} 个文件，工作区共 ${diff.totalFiles} 个变更 (+${diff.totalAdditions} -${diff.totalDeletions})`,
  ];
  if (diff.truncated) {
    sections.push(`注意：清单未包含全部 ${diff.totalFiles} 个变更文件（offset=${diff.offset}, limit=${diff.limit}），验收结论不得声称已核对全部改动。`);
  }
  let budget = 24_000;
  for (const file of diff.files) {
    const header = `\n--- 文件: ${file.path} [${file.status}] (+${file.additions} -${file.deletions}) ---\n`;
    const body = file.lines
      .slice(0, 120)
      .map(l => (l.kind === 'add' ? `+${l.text}` : l.kind === 'del' ? `-${l.text}` : l.kind === 'hunk' ? l.text : ` ${l.text}`))
      .join('\n');
    const chunk = header + body
      + (file.binary ? '\n... (二进制文件，无法逐行核对)' : '')
      + (file.lines.length > 120 || file.truncated ? '\n... (已截断)' : '');
    if (budget - chunk.length < 0 && sections.length > 1) {
      sections.push('\n... (其余文件 Diff 已省略)');
      break;
    }
    sections.push(chunk);
    budget -= chunk.length;
  }
  return sections.join('\n');
}

function buildConversationHistory(messages: ThreadMessage[]): Array<{ role: 'user' | 'assistant'; content: string }> {
  const out: Array<{ role: 'user' | 'assistant'; content: string }> = [];
  for (const m of messages) {
    if (m.role === 'user' || m.role === 'assistant') {
      if (m.kind === 'error') continue;
      out.push({ role: m.role, content: m.text.slice(0, 8000) });
    }
  }
  return out.slice(-10);
}

function normalizeThreadContextSummary(raw: unknown): ThreadContextSummary | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as { text?: unknown; messageCount?: unknown; updatedAt?: unknown };
  if (typeof obj.text !== 'string' || !obj.text.trim()) return null;
  if (typeof obj.messageCount !== 'number' || !Number.isFinite(obj.messageCount) || obj.messageCount < 0) return null;
  return {
    text: obj.text.trim(),
    messageCount: obj.messageCount,
    updatedAt: typeof obj.updatedAt === 'number' && Number.isFinite(obj.updatedAt) ? obj.updatedAt : Date.now(),
  };
}

function getUsableSummaryMessages(messages: ThreadMessage[]): ThreadMessage[] {
  return messages.filter(m => m.kind !== 'error' && typeof m.text === 'string' && m.text.trim().length > 0);
}

function buildConversationDigestForSummary(thread: PipelineThread, maxChars = 18_000): string {
  const usable = getUsableSummaryMessages(thread.messages);
  if (usable.length === 0) return '';

  const touched = new Set<string>();
  const formatted = usable.map((m, idx) => {
    const who = m.role === 'user' ? '用户' : m.actor ?? 'DeepSeek';
    const perLimit = idx < 2 || idx >= usable.length - 4 ? 1800 : 600;
    const body = m.text.trim().slice(0, perLimit);
    for (const ev of m.toolEvents ?? []) {
      if (ev.status !== 'error' && ev.path && (ev.action === 'write' || ev.action === 'edit')) touched.add(ev.path);
    }
    return `[#${idx + 1} ${who}]: ${body}`;
  });

  const sections: string[] = [];
  let budget = maxChars;
  // Preserve earliest turns first, then work backward from most recent turns when tight.
  const head = formatted.slice(0, Math.min(2, formatted.length));
  const tail = formatted.slice(head.length);
  for (const entry of head) {
    const chunk = entry.slice(0, Math.max(200, budget));
    sections.push(chunk);
    budget -= chunk.length + 1;
  }
  const tailKept: string[] = [];
  for (let i = tail.length - 1; i >= 0; i--) {
    const entry = tail[i]!;
    if (budget - entry.length - 1 < 0 && tailKept.length > 0) {
      tailKept.unshift(`...（已折叠中间 ${i + 1} 条早期对话片段）`);
      break;
    }
    tailKept.unshift(entry);
    budget -= entry.length + 1;
  }
  sections.push(...tailKept);

  if (touched.size > 0) {
    sections.push(`\n[曾修改/写入文件]: ${[...touched].slice(0, 40).join(', ')}`);
  }
  if (thread.artifacts.length > 0) {
    sections.push(`[阶段产物]: ${thread.artifacts.slice(-12).map(a => `${a.title}(${a.name})`).join('、')}`);
  }
  return sections.join('\n\n');
}

function buildFallbackThreadDigest(thread: PipelineThread, usable: ThreadMessage[]): string {
  const firstUser = usable.find(m => m.role === 'user');
  const tail = usable.slice(-3);
  return [
    `- 母对话「${thread.title}」共 ${usable.length} 条有效记录。`,
    firstUser ? `- 初始核心诉求：${firstUser.text.replace(/\s+/gu, ' ').slice(0, 260)}` : '',
    ...tail.map(m => `- ${m.role === 'user' ? '用户' : m.actor ?? '助手'}：${m.text.replace(/\s+/gu, ' ').slice(0, 260)}`),
  ]
    .filter(Boolean)
    .join('\n');
}

function buildRecentParentSnippets(parent: PipelineThread): string {
  const usable = getUsableSummaryMessages(parent.messages);
  if (usable.length === 0) return '';
  const picked: ThreadMessage[] = [];
  const firstUser = usable.find(m => m.role === 'user');
  if (firstUser) picked.push(firstUser);
  for (const m of usable.slice(-2)) {
    if (!picked.some(p => p.id === m.id)) picked.push(m);
  }
  return `\n【直接母对话「${parent.title}」关键原文摘录】\n${picked
    .map(m => `${m.role === 'user' ? '用户' : m.actor ?? 'DeepSeek'}: ${m.text.slice(0, 500)}`)
    .join('\n')}`;
}

export class StudioError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export interface SendMessageRequest {
  text: string;
  mode?: ThreadMode;
  model?: string;
  document?: AttachedDocument;
  references?: ReferencedHubItem[];
}

export class StudioService {
  private readonly projectsFile: string;
  private readonly threadsFile: string;
  private readonly artifactsRoot: string;
  private readonly projects = new Map<string, StudioProject>();
  private readonly threads = new Map<string, PipelineThread>();
  private readonly activeControllers = new Map<string, AbortController>();
  private readonly config: StudioConfig;
  private readonly runners: PipelineRunners;
  private readonly monitor: LiveWorkspaceMonitor;
  private readonly traffic: TrafficGuard;
  private readonly brain: BrainLike | null;
  private readonly brainUnavailableReason: string | null;
  private readonly domains: DomainRegistry;
  private readonly tuner: SelfTuner;
  private readonly orchestrator: DomainOrchestrator;
  readonly projectManager: ProjectManagerService;
  readonly workItems: ProjectWorkItemService;
  readonly milestones: ProjectMilestoneService;
  readonly projectTime: ProjectTimeService;
  readonly plugins: AgentPluginFactory;
  readonly dsh: DshPluginRuntime;
  private readonly interactions: AgentInteractionService;

  constructor(
    config: StudioConfig,
    runners: PipelineRunners,
    monitor: LiveWorkspaceMonitor,
    traffic?: TrafficGuard,
    brain?: BrainLike | null,
    brainUnavailableReason?: string,
  ) {
    this.config = config;
    this.runners = runners;
    this.monitor = monitor;
    this.traffic = traffic ?? new TrafficGuard(config.hubDataDir);
    // 显式传入 null 表示共享知识大脑由独立 Hub 持有：此时禁止自建实例，
    // 否则两个实例各自缓存整份 hub/data 并整体写回，会互相覆盖用户数据。
    if (brain === null) {
      this.brain = null;
      this.brainUnavailableReason = brainUnavailableReason ?? '共享知识大脑由独立 Hub 进程持有，工作台不写入共享数据';
    } else {
      this.brain = brain ?? new KnowledgeBrainService({
        dataDir: config.hubDataDir,
        mysqlUrl: process.env.JWS_MYSQL_URL,
        embeddingModel: process.env.JWS_EMBEDDING_MODEL,
      });
      this.brainUnavailableReason = null;
    }
    this.dsh = new DshPluginRuntime(config);
    this.plugins = new AgentPluginFactory(config, () => this.brain, this.dsh);
    this.interactions = new AgentInteractionService(thread => this.emitThread(thread));
    this.domains = new DomainRegistry();
    this.tuner = new SelfTuner(config.hubDataDir, this.brain ?? undefined);
    this.orchestrator = new DomainOrchestrator(config.studioDataDir, this, this.domains);
    this.projectsFile = join(config.studioDataDir, 'projects.json');
    this.threadsFile = join(config.studioDataDir, 'threads.json');
    this.artifactsRoot = join(config.studioDataDir, 'artifacts');
    mkdirSync(config.studioDataDir, { recursive: true });
    mkdirSync(this.artifactsRoot, { recursive: true });
    this.load();
    this.projectManager = new ProjectManagerService(config.studioDataDir, {
      projects: () => this.listStudioProjects(),
      threads: () => this.listThreads(),
      model: request => this.runDeepSeek(request),
      catalog: () => readProjectCatalog(config.jwsRoot, config.projectsRoot),
      deliverySummary: projectId => this.workItems.summary(projectId),
      completionIssue: projectId => this.milestones.completionIssue(projectId),
      statusIssue: (projectId, status) => {
        const timer = this.projectTime.overview(projectId).timer;
        return timer?.projectId === projectId && (status === 'completed' || status === 'paused' && timer.state === 'running') ? '请先暂停或结束本项目计时，再暂停项目；标为完成前需结束或放弃本项目计时' : null;
      },
    });
    this.workItems = new ProjectWorkItemService(config.studioDataDir, {
      projects: () => this.listStudioProjects(), threads: () => this.listThreads(), readArtifact: (id, name) => this.readArtifact(id, name),
      sourceOutput: (source, projectId) => {
        const run = this.projectManager.getRun(source.runId);
        const task = run.tasks.find(task => task.id === source.taskId);
        if (run.projectId !== projectId || !task || task.status !== 'completed') throw new StudioError(409, '项目规划来源不可用或不属于当前项目');
        return projectWorkSourceText(run, task);
      },
    });
    this.milestones = new ProjectMilestoneService(config.studioDataDir, { projects: () => this.listStudioProjects(), workItems: projectId => this.workItems.list(projectId).items });
    this.projectTime = new ProjectTimeService(config.studioDataDir, { projects: () => this.listStudioProjects(), workItems: id => this.workItems.list(id).items, projectStatus: id => this.projectManager.profileFor(id).status });
  }

  /**
   * 把附件里的图片抽成多模态入参。
   * 图片不能拼进 prompt 文本（base64 会撑爆上下文），必须以 images 字段单独携带。
   */
  private static imagesOf(doc: AttachedDocument | undefined): Array<{ mime: string; base64: string; name?: string }> | undefined {
    if (!doc || doc.kind !== 'image' || !doc.base64 || !doc.mime) return undefined;
    return [{ mime: doc.mime, base64: doc.base64, name: doc.name }];
  }

  /** 附件在 prompt 里的文字占位：图片只留说明，文本才拼正文。*/
  private static docPromptBlock(doc: AttachedDocument | undefined, label: string): string {
    if (!doc) return '';
    if (doc.kind === 'image') return `\n【${label}：${doc.name}】\n（图片已作为多模态输入随本条消息发送，请直接查看图片内容）`;
    return `\n【${label}：${doc.name}】\n${doc.content}`;
  }

  private async runDeepSeek(request: DeepSeekRunRequest): Promise<DeepSeekRunOutput> {
    const thread = request.threadId ? this.threads.get(request.threadId) : undefined;
    return await this.runners.runDeepSeek({
      ...request,
      toolRegistry: this.plugins.registry({
        cwd: request.cwd, signal: request.signal,
        projectId: thread?.projectId ?? request.projectId, domainId: request.domainId,
        invokeLocalAgent: async ({ target, task, readOnly }) => {
          const detail = inspectLocalProjectAgent(this.config.projectsRoot, target);
          const systemPrompt = buildLocalAgentSystemPrompt(detail, readOnly === true);
          const isolatedRegistry = createIsolatedProjectToolRegistry(
            detail.cwd,
            this.config.projectsRoot,
            readOnly === true,
            request.signal,
          );
          const out = await this.runners.runDeepSeek({
            cwd: detail.cwd,
            prompt: task,
            systemPrompt,
            model: request.model,
            signal: request.signal,
            toolRegistry: isolatedRegistry,
            maxSteps: 18,
          });
          return [
            `【已唤醒本地项目 Agent：${detail.id} (${detail.cwd})】`,
            `模式：${readOnly === true ? '只读核查' : '受控执行'}`,
            '',
            out.finalResponse.trim() || '（子 Agent 执行完成，无文本回复）',
          ].join('\n');
        },
        ...(thread ? {
          askUser: (input: Record<string, unknown>) => this.interactions.ask(thread, input, request.signal),
          updatePlan: (input: Record<string, unknown>) => this.interactions.updatePlan(thread, input),
        } : {}),
      }),
    });
  }

  answerQuestion(threadId: string, questionId: string, input: Record<string, unknown>): PipelineThread {
    return this.interactions.answer(this.getThread(threadId), questionId, input);
  }

  private reopenProjectForWork(item: ProjectWorkItemView): ProjectWorkItemView {
    this.reopenProjectIfIncomplete(item.projectId);
    return item;
  }
  private reopenProjectIfIncomplete(projectId: string) {
    if (this.projectManager.profileFor(projectId).status === 'completed' && (this.workItems.summary(projectId).percent !== 100 || this.milestones.completionIssue(projectId))) this.projectManager.updateProfile(projectId, { status: 'active' });
  }
  createProjectMilestone(projectId: string, input: Record<string, unknown>) {
    const result = this.milestones.create(projectId, input); this.reopenProjectIfIncomplete(projectId); return result;
  }
  updateProjectMilestone(id: string, input: Record<string, unknown>) {
    const result = this.milestones.patch(id, input); this.reopenProjectIfIncomplete(result.projectId); return result;
  }
  actProjectMilestone(id: string, input: Record<string, unknown>) {
    const result = this.milestones.act(id, input); this.reopenProjectIfIncomplete(result.projectId); return result;
  }
  createProjectWorkItem(projectId: string, input: Record<string, unknown>): ProjectWorkItemView {
    return this.reopenProjectForWork(this.workItems.create(projectId, input));
  }
  updateProjectWorkItem(id: string, input: Record<string, unknown>): ProjectWorkItemView {
    return this.reopenProjectForWork(this.workItems.patch(id, input));
  }
  createWorkItemFromPlan(runId: string, taskId: string): ProjectWorkItemView {
    const run = this.projectManager.getRun(runId);
    const task = run.tasks.find(task => task.id === taskId);
    if (!task || task.status !== 'completed' || !task.output.trim()) throw new StudioError(409, '请先完成该规划产物，再转为项目工作项');
    return this.reopenProjectForWork(this.workItems.create(run.projectId, { title: task.title, description: task.instruction,
      criteria: task.acceptance.split(/\r?\n/u).map(line => line.trim()).filter(Boolean), deliveryKind: task.role === 'algorithm' ? 'implementation' : 'document' },
      { runId, taskId, outputHash: createHash('sha256').update(projectWorkSourceText(run, task)).digest('hex') }));
  }
  private workPlanSource(runId: string, taskId: string) {
    const run = this.projectManager.getRun(runId); const task = run.tasks.find(task => task.id === taskId);
    if (!task || task.role !== 'decompose' || task.status !== 'completed' || !task.output.trim()) throw new StudioError(409, '请先完成项目拆解角色的产物，再预览或导入工作项计划');
    return { projectId: run.projectId, output: task.output, source: { runId, taskId, outputHash: createHash('sha256').update(projectWorkSourceText(run, task)).digest('hex') } };
  }
  previewProjectWorkPlan(runId: string, taskId: string, plan?: unknown) {
    const origin = this.workPlanSource(runId, taskId);
    return this.workItems.previewPlan(origin.projectId, origin.source, plan ?? origin.output);
  }
  importProjectWorkPlan(runId: string, taskId: string, input: Record<string, unknown>) {
    const origin = this.workPlanSource(runId, taskId);
    const result = this.workItems.importPlan(origin.projectId, origin.source, input.plan ?? origin.output, input.fingerprint);
    if (result.items[0]) this.reopenProjectForWork(result.items[0]);
    return result;
  }
  prepareWorkItemThread(id: string, revision: number): { item: ProjectWorkItemView; thread: PipelineThread } {
    const item = this.workItems.get(id);
    let thread = this.listThreads().find(thread => this.workItems.bindingMatches(item, thread));
    if (thread && item.status === 'accepted') return { item, thread };
    this.workItems.assertRunnable(id);
    if (!thread) {
      this.workItems.assertRunnable(id, revision);
      thread = this.createThread({ projectId: item.projectId, mode: 'pipeline', title: item.title,
        workItem: { id: item.id, requirementVersion: item.requirementVersion, generation: item.generation }, workItemContext: this.workItems.context(id) });
    }
    return { item: this.workItems.bind(id, revision, thread), thread };
  }
  startWorkItem(id: string, revision: number): { item: ProjectWorkItemView; thread: PipelineThread } {
    this.workItems.assertRunnable(id, revision);
    const prepared = this.prepareWorkItemThread(id, revision);
    const thread = prepared.thread;
    if (thread.status === 'running') return { item: this.workItems.get(id), thread };
    if (thread.status === 'completed') throw new StudioError(409, '研发已结束，请提交验收；需要修改时先记录返工');
    const result = thread.status === 'idle' ? this.sendMessage(thread.id, { text: '按当前工作项需求实施并完成独立验证。', mode: 'pipeline' }) : this.resumeThread(thread.id, '继续当前项目工作项的未完成步骤。');
    return { item: this.workItems.get(id), thread: result };
  }
  stopWorkItem(id: string, revision: number): ProjectWorkItemView {
    const item = this.workItems.get(id); this.workItems.assertMutable(id, revision, true);
    if (item.status !== 'in_progress' || item.execution?.status !== 'running') throw new StudioError(409, '本工作项当前没有正在执行的研发');
    this.cancelThread(item.execution.threadId); return this.workItems.stopped(id, revision);
  }
  actProjectWorkItem(id: string, input: Record<string, unknown>): ProjectWorkItemView {
    if (input.action === 'cancel') {
      this.workItems.validateAction(id, input, true);
      const item = this.workItems.get(id); if (item.execution?.status === 'running') this.cancelThread(item.execution.threadId);
    }
    return this.reopenProjectForWork(this.workItems.act(id, input));
  }
  private beginWorkItemExecution(thread: PipelineThread): void {
    const workspaceKey = (cwd: string) => { try { return this.normalizePathKey(realpathSync(cwd)); } catch { return this.normalizePathKey(cwd); } };
    const current = workspaceKey(thread.cwd);
    if (this.listThreads().some(other => {
      if (other.id === thread.id || other.status !== 'running' || !(thread.workItem || other.workItem)) return false;
      const workspace = workspaceKey(other.cwd);
      return workspace === current || workspace.startsWith(current + sep) || current.startsWith(workspace + sep);
    })) throw new StudioError(409, '当前工作区已有会话正在执行，工作项研发需独占此工作区');
    const item = this.workItems.assertThread(thread);
    if (!item) return;
    const status = this.projectManager.profileFor(item.projectId).status;
    if (status === 'planned') this.projectManager.updateProfile(item.projectId, { status: 'active' });
    else if (status !== 'active') throw new StudioError(409, '请先将项目状态改为进行中');
    this.workItems.markStarted(item.id);
  }

  getTrafficSummary(): TrafficSummary {
    return this.traffic.getSummary();
  }

  updateTrafficBudget(patch: Partial<TrafficBudgetConfig>): TrafficBudgetConfig {
    return this.traffic.updateBudget(patch);
  }

  listDomains(): DomainPackSpec[] {
    return this.domains.list();
  }

  routeCommand(text: string, preferredDomain?: string): CommandRoutingPlan {
    return this.domains.route(text, preferredDomain);
  }

  listTunerPolicies(domainId?: string): TunerPolicy[] {
    return this.tuner.listPolicies(domainId);
  }

  getTunerMetrics(domainId: string) {
    return this.tuner.getMetrics(domainId);
  }

  rollbackTunerPolicy(domainId: string, reason?: string): TunerPolicy | null {
    return this.tuner.rollbackPolicy(domainId, reason);
  }

  listOrchestrations(): OrchestratedRun[] {
    return this.orchestrator.listRuns();
  }

  startOrchestration(input: {
    text: string;
    cwd?: string;
    projectId?: string;
    mode?: ThreadMode;
    preferredDomain?: string;
  }): OrchestratedRun {
    const cwd = resolve(input.cwd ?? this.config.jwsRoot);
    if (!isAllowedProjectPath(cwd, this.config.projectsRoot, this.config.jwsRoot) || !existsSync(cwd)) {
      throw new StudioError(400, '工作目录不在受支持的项目根目录下或目录不存在');
    }
    return this.orchestrator.startRun({
      text: input.text,
      cwd,
      projectId: input.projectId,
      mode: input.mode,
      preferredDomain: input.preferredDomain,
    });
  }

  private normalizePathKey(p: string): string {
    const res = resolve(p);
    return process.platform === 'win32' ? res.toLowerCase() : res;
  }

  private findOrCreateProjectForCwd(cwd: string, preferredName?: string): StudioProject {
    const key = this.normalizePathKey(cwd);
    const existing = [...this.projects.values()].find(p => this.normalizePathKey(p.cwd) === key);
    if (existing) return existing;
    const now = Date.now();
    const project: StudioProject = {
      id: randomUUID(),
      name: preferredName?.trim() || basename(cwd) || '工作区项目',
      cwd: resolve(cwd),
      description: '',
      pinned: false,
      previewUrl: null,
      demoEntry: null,
      createdAt: now,
      updatedAt: now,
    };
    this.projects.set(project.id, project);
    return project;
  }

  private load(): void {
    if (existsSync(this.projectsFile)) {
      try {
        const rawProjects = JSON.parse(readFileSync(this.projectsFile, 'utf8')) as unknown;
        if (Array.isArray(rawProjects)) {
          for (const item of rawProjects) {
            if (!item || typeof item !== 'object') continue;
            const proj = item as Partial<StudioProject>;
            if (typeof proj.id !== 'string' || typeof proj.cwd !== 'string') continue;
            this.projects.set(proj.id, {
              id: proj.id,
              name: typeof proj.name === 'string' && proj.name.trim() ? proj.name.trim() : basename(proj.cwd) || '项目任务',
              cwd: resolve(proj.cwd),
              description: typeof proj.description === 'string' ? proj.description : '',
              pinned: Boolean(proj.pinned),
              previewUrl: typeof proj.previewUrl === 'string' ? proj.previewUrl : null,
              demoEntry: typeof proj.demoEntry === 'string' ? proj.demoEntry : null,
              createdAt: typeof proj.createdAt === 'number' ? proj.createdAt : Date.now(),
              updatedAt: typeof proj.updatedAt === 'number' ? proj.updatedAt : Date.now(),
            });
          }
        }
      } catch {
        /* retain corrupt file untouched without crashing startup */
      }
    }

    if (!existsSync(this.threadsFile)) return;
    try {
      const raw = JSON.parse(readFileSync(this.threadsFile, 'utf8')) as unknown;
      if (!Array.isArray(raw)) return;
      for (const item of raw) {
        if (!item || typeof item !== 'object' || typeof (item as { id?: unknown }).id !== 'string') continue;
        const rawThread = item as PipelineThread & { dshSessionId?: unknown };
        delete rawThread.dshSessionId;
        rawThread.model = normalizeDeepSeekModel(rawThread.model, this.config.defaultModel);
        rawThread.cwd = resolve(rawThread.cwd || this.config.jwsRoot);
        const ownerProject =
          (rawThread.projectId && this.projects.get(rawThread.projectId)) ||
          this.findOrCreateProjectForCwd(rawThread.cwd, rawThread.projectName);
        rawThread.projectId = ownerProject.id;
        rawThread.projectName = ownerProject.name;
        if (typeof rawThread.parentId !== 'string') rawThread.parentId = null;
        if (rawThread.previewUrl === undefined) rawThread.previewUrl = null;
        rawThread.contextSummary = normalizeThreadContextSummary(rawThread.contextSummary);
        for (const st of rawThread.stages ?? []) {
          if ((st.id as string) === 'dsh_dev') st.id = 'deepseek_dev';
          if ((st.actor as string) === 'DSH') st.actor = 'DeepSeek';
        }
        for (const msg of rawThread.messages ?? []) {
          if ((msg.actor as string) === 'DSH') msg.actor = 'DeepSeek';
        }
        for (const art of rawThread.artifacts ?? []) {
          if ((art.stageId as string) === 'dsh_dev') art.stageId = 'deepseek_dev';
        }
        if (rawThread.question?.status === 'pending') {
          rawThread.question.status = 'interrupted';
          const askedMessage = (rawThread.messages ?? []).find(message => message.id === rawThread.question!.id);
          if (askedMessage) askedMessage.title = '向你确认 · 因服务重启中断';
        }
        if (rawThread.status === 'running') {
          rawThread.status = 'cancelled';
          rawThread.lastError = '服务重启中断了本轮执行，可重新发送或发起返工。';
          // 记录实际中断的阶段，恢复时据此从正确位置继续，而不是一律重跑开发。
          const interrupted = (rawThread.stages ?? []).find(st => st.status === 'running');
          rawThread.currentStage = (interrupted?.id as StageId | undefined) ?? null;
          rawThread.interruptKind = 'cancelled';
          for (const st of rawThread.stages) {
            if (st.status === 'running') {
              st.status = 'failed';
              st.finishedAt = Date.now();
            }
          }
        }
        this.threads.set(rawThread.id, rawThread);
      }

      for (const thread of this.threads.values()) {
        if (thread.parentId) {
          const parent = this.threads.get(thread.parentId);
          if (!parent || parent.projectId !== thread.projectId || parent.id === thread.id) {
            thread.parentId = null;
          }
        }
      }
    } catch {
      /* retain corrupt file untouched without crashing startup */
    }
  }

  private persistProjects(): void {
    const list = this.listStudioProjects();
    atomicWriteJson(this.projectsFile, list);
  }

  private persist(): void {
    const list = [...this.threads.values()].sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt);
    atomicWriteJson(this.threadsFile, list);
    this.persistProjects();
  }

  private emitProject(project: StudioProject): void {
    this.persistProjects();
    this.monitor.emit('project', project);
  }

  private emitThread(thread: PipelineThread): void {
    this.persist();
    try { this.workItems?.observeThread(thread); }
    catch { if (this.workItems) this.workItems.lastError = '研发结果已保存，工作项同步暂未完成；刷新后将重试'; }
    this.monitor.emit('thread', thread);
  }

  private saveArtifact(thread: PipelineThread, name: string, title: string, content: string, stageId?: StageId): ArtifactMeta {
    const dir = join(this.artifactsRoot, thread.id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, name), content, 'utf8');
    const meta: ArtifactMeta = {
      name,
      title,
      ...(stageId ? { stageId } : {}),
      createdAt: Date.now(),
      size: Buffer.byteLength(content, 'utf8'),
    };
    const idx = thread.artifacts.findIndex(a => a.name === name);
    if (idx >= 0) thread.artifacts[idx] = meta;
    else thread.artifacts.push(meta);
    return meta;
  }

  readArtifact(threadId: string, name: string): { name: string; content: string } {
    const thread = this.getThread(threadId);
    if (!/^[a-zA-Z0-9._-]+$/u.test(name)) throw new StudioError(400, '文档名称无效');
    const file = join(this.artifactsRoot, thread.id, name);
    if (!existsSync(file)) throw new StudioError(404, '阶段文档不存在');
    return { name, content: readFileSync(file, 'utf8') };
  }

  listStudioProjects(): StudioProject[] {
    return [...this.projects.values()].sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt);
  }

  getStudioProject(id: string): StudioProject {
    const project = this.projects.get(id);
    if (!project) throw new StudioError(404, '项目任务不存在');
    return project;
  }

  syncProjectCatalog(requestedNames?: unknown): ProjectCatalogSyncResult {
    const catalog = readProjectCatalog(this.config.jwsRoot, this.config.projectsRoot);
    if (!catalog) throw new StudioError(404, '未找到本地项目盘点，请先生成项目目录 JSON');
    if (requestedNames !== undefined && (!Array.isArray(requestedNames) || requestedNames.length === 0 || requestedNames.length > 512 || requestedNames.some(name => typeof name !== 'string'))) throw new StudioError(400, '请选择有效的盘点项目');
    const selected = requestedNames === undefined ? null : new Set(requestedNames as string[]);
    if (selected && [...selected].some(name => !catalog.entries.some(entry => entry.name === name))) throw new StudioError(404, '所选项目不在当前盘点中');
    if (selected && catalog.entries.some(entry => selected.has(entry.name) && !entry.enrollable)) throw new StudioError(400, '环境、素材与归档仅作为参考目录');
    const candidates = catalog.entries.filter(entry => entry.enrollable && (!selected || selected.has(entry.name)));
    const unavailable = candidates.filter(entry => !entry.available);
    if (unavailable.length) throw new StudioError(400, `项目目录不可用，请更新盘点：${unavailable.map(entry => entry.name).join('、')}`);
    const original = new Map([...this.projects.entries()].map(([id, project]) => [id, structuredClone(project)]));
    const existingByName = new Map(this.listStudioProjects().map(project => [catalogEntryForDirectory(catalog, project.cwd)?.name, project]));
    const changed: StudioProject[] = [];
    const seeds: Parameters<ProjectManagerService['seedCatalogProfiles']>[0] = [];
    let created = 0;
    const now = Date.now();
    try {
      for (const entry of candidates) {
        let project = existingByName.get(entry.name);
        if (!project) {
          project = { id: randomUUID(), name: entry.name, cwd: entry.path, description: entry.summary, pinned: false, previewUrl: null, demoEntry: null, createdAt: now, updatedAt: now };
          this.projects.set(project.id, project); existingByName.set(entry.name, project); changed.push(project); created++;
        } else if (!project.description.trim()) {
          project = { ...project, description: entry.summary, updatedAt: now };
          this.projects.set(project.id, project); existingByName.set(entry.name, project); changed.push(project);
        }
        seeds.push({ projectId: project.id, goal: entry.summary, nextStep: entry.nextStep, defaultStatus: original.has(project.id) ? 'active' : 'planned' });
      }
      if (changed.length) this.persistProjects();
      this.projectManager.seedCatalogProfiles(seeds);
    } catch (error) {
      this.projects.clear(); for (const [id, project] of original) this.projects.set(id, project);
      if (changed.length) { try { this.persistProjects(); } catch { throw new StudioError(500, '项目同步失败，原项目记录的恢复保存也未完成，请检查数据目录'); } }
      throw error;
    }
    for (const project of changed) this.monitor.emit('project', project);
    return { created, existing: candidates.length - created, managedProjects: this.projects.size, referenceEntries: catalog.entries.filter(entry => !entry.enrollable).length };
  }

  createStudioProject(input: {
    name?: string;
    cwd?: string;
    folderName?: string;
    createEmptyDir?: boolean;
    description?: string;
    pinned?: boolean;
    previewUrl?: string | null;
    demoEntry?: string | null;
  } = {}): StudioProject {
    let cwd: string;
    if (input.createEmptyDir) {
      try {
        cwd = createWorkspaceDirectory(this.config.projectsRoot, input.folderName || input.name || 'live-project');
      } catch (err) {
        throw new StudioError(400, err instanceof Error ? err.message : '创建空白项目目录失败');
      }
    } else {
      cwd = resolve(input.cwd ?? this.config.jwsRoot);
      if (!isAllowedProjectPath(cwd, this.config.projectsRoot, this.config.jwsRoot) || !existsSync(cwd)) {
        throw new StudioError(400, '工作目录不在受支持的项目根目录下或目录不存在');
      }
    }
    const now = Date.now();
    const project: StudioProject = {
      id: randomUUID(),
      name: input.name?.trim() || basename(cwd) || '新建大任务',
      cwd,
      description: input.description?.trim() ?? '',
      pinned: Boolean(input.pinned),
      previewUrl: typeof input.previewUrl === 'string' && input.previewUrl.trim() ? input.previewUrl.trim() : null,
      demoEntry: typeof input.demoEntry === 'string' && input.demoEntry.trim() ? input.demoEntry.trim() : null,
      createdAt: now,
      updatedAt: now,
    };
    this.projects.set(project.id, project);
    this.emitProject(project);
    this.monitor.watchWorkspace(project.cwd);
    return project;
  }

  updateStudioProject(
    id: string,
    patch: {
      name?: string;
      description?: string;
      pinned?: boolean;
      previewUrl?: string | null;
      demoEntry?: string | null;
    },
  ): StudioProject {
    const project = this.getStudioProject(id);
    if (typeof patch.name === 'string' && patch.name.trim()) {
      project.name = patch.name.trim().slice(0, 120);
      for (const thread of this.threads.values()) {
        if (thread.projectId === id) thread.projectName = project.name;
      }
    }
    if (typeof patch.description === 'string') project.description = patch.description.slice(0, 500);
    if (typeof patch.pinned === 'boolean') project.pinned = patch.pinned;
    if (patch.previewUrl !== undefined) {
      project.previewUrl = typeof patch.previewUrl === 'string' && patch.previewUrl.trim() ? patch.previewUrl.trim() : null;
    }
    if (patch.demoEntry !== undefined) {
      project.demoEntry = typeof patch.demoEntry === 'string' && patch.demoEntry.trim() ? patch.demoEntry.trim() : null;
    }
    project.updatedAt = Date.now();
    this.persist();
    this.monitor.emit('project', project);
    return project;
  }

  deleteStudioProject(id: string): void {
    this.getStudioProject(id);
    if (this.workItems.hasHistory(id) || this.milestones.hasHistory(id) || this.projectTime.hasHistory(id)) throw new StudioError(409, '项目含工作项、里程碑、工时或交付记录，请保留项目并使用暂停或完成状态');
    if (this.projectManager.hasActiveRun(id)) {
      throw new StudioError(409, '该项目仍有正在执行的 Agent 调度，请先停止后再删除');
    }
    const owned = [...this.threads.values()].filter(t => t.projectId === id);
    if (owned.some(t => t.status === 'running')) {
      throw new StudioError(409, '该项目下仍有正在运行的会话，请先停止后再删除');
    }
    for (const thread of owned) {
      this.threads.delete(thread.id);
      rmSync(join(this.artifactsRoot, thread.id), { recursive: true, force: true });
      this.monitor.emit('thread_deleted', { id: thread.id });
    }
    this.projects.delete(id);
    this.persist();
    this.monitor.emit('project_deleted', { id });
  }

  listThreads(): PipelineThread[] {
    return [...this.threads.values()].sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt);
  }

  getThread(id: string): PipelineThread {
    const thread = this.threads.get(id);
    if (!thread) throw new StudioError(404, '会话不存在');
    return thread;
  }

  createThread(input: {
    projectId?: string;
    parentId?: string | null;
    cwd?: string;
    title?: string;
    mode?: ThreadMode;
    model?: string;
    provider?: string;
    autoAdvance?: boolean | Partial<AutoAdvanceConfig>;
    workItem?: PipelineThread['workItem'];
    workItemContext?: string;
  } = {}): PipelineThread {
    const model = input.model === undefined ? normalizeDeepSeekModel(this.config.defaultModel) : validateRequestedModel(input.model);
    let parent: PipelineThread | null = null;
    if (input.parentId) {
      parent = this.getThread(input.parentId);
    }

    let project: StudioProject;
    if (parent?.projectId && this.projects.has(parent.projectId)) {
      project = this.getStudioProject(parent.projectId);
    } else if (input.projectId) {
      project = this.getStudioProject(input.projectId);
    } else {
      const requestedCwd = resolve(parent?.cwd ?? input.cwd ?? this.config.jwsRoot);
      if (!isAllowedProjectPath(requestedCwd, this.config.projectsRoot, this.config.jwsRoot) || !existsSync(requestedCwd)) {
        throw new StudioError(400, '工作目录不在受支持的项目根目录下或目录不存在');
      }
      project = this.findOrCreateProjectForCwd(requestedCwd);
    }

    const cwd = parent?.cwd ?? project.cwd;
    if (!isAllowedProjectPath(cwd, this.config.projectsRoot, this.config.jwsRoot) || !existsSync(cwd)) {
      throw new StudioError(400, '工作目录不在受支持的项目根目录下或目录不存在');
    }

    const mode: ThreadMode =
      input.mode === 'pipeline' || input.mode === 'major' || input.mode === 'chat' || input.mode === 'autopilot'
        ? input.mode
        : 'chat';
    const now = Date.now();
    const defaultTitle = parent
      ? `${parent.title.slice(0, 18)} · 子会话`
      : mode === 'autopilot'
        ? `${project.name} · 自动拆解直播`
        : mode === 'chat'
          ? `${project.name} · 新会话`
          : `${project.name} · 新任务`;
    const thread: PipelineThread = {
      id: randomUUID(),
      ...(input.workItem ? { workItem: structuredClone(input.workItem) } : {}),
      projectId: project.id,
      parentId: parent?.id ?? null,
      title: input.title?.trim() || defaultTitle,
      cwd,
      projectName: project.name,
      mode,
      status: 'idle',
      pinned: false,
      provider: input.provider ?? this.config.defaultProvider,
      model,
      previewUrl: null,
      createdAt: now,
      updatedAt: now,
      lastError: null,
      reviewDecision: null,
      round: 0,
      stages: buildStages(mode, this.config.traeReview, this.config.devAgent),
      messages: input.workItemContext ? [{ id: randomUUID(), role: 'system', kind: 'text', actor: 'Jws', title: '工作项需求快照', text: input.workItemContext, createdAt: now }] : [],
      artifacts: [],
      contextSummary: null,
      autoAdvance: resolveAutoAdvance(mode, input.autoAdvance),
      pauseReason: null,
      stagnantRounds: 0,
      lastReviewFingerprint: null,
    };
    project.updatedAt = now;
    this.threads.set(thread.id, thread);
    this.emitThread(thread);
    this.monitor.emit('project', project);
    this.monitor.watchWorkspace(thread.cwd, () => this.threads.get(thread.id)?.gitBaseline ?? null);
    return thread;
  }

  updateThreadMeta(
    id: string,
    patch: { pinned?: boolean; title?: string; mode?: ThreadMode; model?: string; previewUrl?: string | null },
  ): PipelineThread {
    const thread = this.getThread(id);
    const model = patch.model === undefined ? undefined : validateRequestedModel(patch.model);
    if (thread.workItem && patch.mode && !['pipeline', 'major'].includes(patch.mode)) throw new StudioError(409, '项目工作项需使用研发流水线或重大任务模式');
    if (thread.status === 'running' && patch.mode && patch.mode !== thread.mode) {
      throw new StudioError(409, '运行中不能切换执行模式');
    }
    if (typeof patch.pinned === 'boolean') thread.pinned = patch.pinned;
    if (typeof patch.title === 'string' && patch.title.trim()) thread.title = patch.title.trim().slice(0, 120);
    if (model !== undefined) thread.model = model;
    if (patch.previewUrl !== undefined) {
      thread.previewUrl = typeof patch.previewUrl === 'string' && patch.previewUrl.trim() ? patch.previewUrl.trim() : null;
    }
    if (patch.mode && patch.mode !== thread.mode) {
      thread.mode = patch.mode;
      if (thread.round === 0) thread.stages = buildStages(patch.mode, this.config.traeReview, this.config.devAgent);
    }
    thread.updatedAt = Date.now();
    this.emitThread(thread);
    return thread;
  }

  deleteThread(id: string): void {
    this.getThread(id);
    const toRemove = new Set<string>([id]);
    let added = true;
    while (added) {
      added = false;
      for (const candidate of this.threads.values()) {
        if (candidate.parentId && toRemove.has(candidate.parentId) && !toRemove.has(candidate.id)) {
          toRemove.add(candidate.id);
          added = true;
        }
      }
    }
    for (const targetId of toRemove) {
      const target = this.threads.get(targetId);
      if (target?.workItem) {
        throw new StudioError(409, '该会话关联项目工作项和交付记录，请保留研发历史');
      }
      if (target?.status === 'running') {
        throw new StudioError(409, '请先停止正在运行的会话或其子会话后再删除');
      }
    }
    for (const targetId of toRemove) {
      this.threads.delete(targetId);
      rmSync(join(this.artifactsRoot, targetId), { recursive: true, force: true });
      this.monitor.emit('thread_deleted', { id: targetId });
    }
    this.persist();
  }

  cancelThread(id: string): PipelineThread {
    const thread = this.getThread(id);
    const controller = this.activeControllers.get(id);
    this.interactions.cancel(thread);
    if (controller) {
      controller.abort();
      this.activeControllers.delete(id);
    }
    if (thread.status === 'running') {
      thread.status = 'cancelled';
      thread.lastError = '用户已中止当前执行';
      for (const st of thread.stages) {
        if (st.status === 'running') {
          st.status = 'failed';
          st.finishedAt = Date.now();
        }
      }
      thread.updatedAt = Date.now();
      this.emitThread(thread);
    }
    return thread;
  }

  sendMessage(threadId: string, req: SendMessageRequest): PipelineThread {
    const thread = this.getThread(threadId);
    if (this.activeControllers.has(thread.id) || thread.status === 'running') {
      throw new StudioError(409, '当前线程正在执行中，请等待完成或先点击停止');
    }
    const model = req.model === undefined ? normalizeDeepSeekModel(thread.model, this.config.defaultModel) : validateRequestedModel(req.model);
    let text = req.text?.trim() ?? '';
    if (!text) throw new StudioError(400, '请输入需求或问题内容');
    if (thread.workItem) {
      if (req.mode && !['pipeline', 'major'].includes(req.mode)) throw new StudioError(409, '项目工作项需使用研发流水线或重大任务模式');
      const context = this.workItems.context(thread.workItem.id);
      text = context + '\n\n【本次执行要求】\n' + text;
    }
    this.beginWorkItemExecution(thread);

    const priorHistory = buildConversationHistory(thread.messages);
    if (req.mode) thread.mode = req.mode;
    thread.model = model;
    if (
      thread.messages.length === 0 &&
      (thread.title.endsWith('· 新任务') ||
        thread.title.endsWith('· 新会话') ||
        thread.title.endsWith('· 子会话') ||
        thread.title.endsWith('· 自动拆解直播'))
    ) {
      thread.title = text.replace(/\s+/gu, ' ').slice(0, 34);
    }

    const userMsg: ThreadMessage = {
      id: randomUUID(),
      role: 'user',
      kind: 'text',
      text,
      createdAt: Date.now(),
      ...(req.document ? { documentName: req.document.name } : {}),
      ...(req.references?.length ? { references: req.references } : {}),
    };
    thread.messages.push(userMsg);
    // 在重置状态前保存上一轮快照，否则“继续 work”这类补充指令会丢失上一轮目标、阶段与错误。
    if (thread.round > 0 || thread.stages.some(s => s.status !== 'pending')) {
      thread.lastRoundSnapshot = captureRoundSnapshot(thread);
    }
    thread.lastError = null;
    // 上一轮被打断时留下的中断标记、执行计划与旧问答必须在开新一轮前清掉：
    // 否则几轮前任务留下的 agentPlan 会永远贴在最新对话最底部，造成跨任务串台的错觉。
    thread.interruptKind = null;
    thread.agentPlan = undefined;
    if (thread.question && thread.question.status !== 'pending') {
      thread.question = undefined;
    }
    thread.status = 'running';
    thread.updatedAt = Date.now();
    if (thread.projectId && this.projects.has(thread.projectId)) {
      const owner = this.projects.get(thread.projectId)!;
      owner.updatedAt = thread.updatedAt;
      this.monitor.emit('project', owner);
    }
    this.monitor.watchWorkspace(thread.cwd, () => this.threads.get(thread.id)?.gitBaseline ?? null);

    const controller = new AbortController();
    this.activeControllers.set(thread.id, controller);

    if (thread.mode === 'chat') {
      this.emitThread(thread);
      void this.executeChat(thread, text, priorHistory, req.document, req.references, controller);
    } else if (thread.mode === 'autopilot') {
      thread.autopilotPlan = undefined;
      thread.round += 1;
      thread.reviewDecision = null;
      thread.stages = buildStages('autopilot');
      this.emitThread(thread);
      void this.executeAutopilot(thread, text, priorHistory, req.document, req.references, controller);
    } else {
      thread.round += 1;
      thread.reviewDecision = null;
      thread.stages = buildStages(thread.mode, this.config.traeReview, this.config.devAgent);
      thread.reviewedPaths = [];
      thread.reviewedHashes = undefined;
      this.emitThread(thread);
      void this.executePipeline(thread, text, priorHistory, req.document, req.references, controller, false);
    }
    return thread;
  }

  reworkThread(threadId: string, extraInstruction = ''): PipelineThread {
    const thread = this.getThread(threadId);
    if (this.activeControllers.has(thread.id) || thread.status === 'running') {
      throw new StudioError(409, '当前线程正在运行中');
    }
    const lastReview = [...thread.messages]
      .reverse()
      .find(m => m.actor === 'Antigravity' || (m.actor === 'Codex' && m.artifactName?.includes('review')));
    const userNote = extraInstruction.trim();
    if (!lastReview && !userNote) {
      throw new StudioError(400, '没有可依据的验收意见，请补充返工说明');
    }
    this.beginWorkItemExecution(thread);

    const priorHistory = buildConversationHistory(thread.messages);

    if (userNote) {
      thread.messages.push({
        id: randomUUID(),
        role: 'user',
        kind: 'text',
        text: `【返工要求】\n${userNote}`,
        createdAt: Date.now(),
      });
    }

    thread.round += 1;
    thread.lastError = null;
    thread.pauseReason = null;
    thread.stagnantRounds = 0;
    thread.reviewDecision = null;
    thread.status = 'running';
    const stages = buildStages(thread.mode === 'chat' ? 'pipeline' : thread.mode, this.config.traeReview, this.config.devAgent);
    const planStage = stages.find(s => s.id === 'codex_plan');
    if (planStage) {
      planStage.status = 'skipped';
      planStage.summary = '沿用既有计划并直接根据验收意见返工';
    }
    thread.stages = stages;
    thread.updatedAt = Date.now();
    this.emitThread(thread);

    const feedbackPrompt = [
      '请根据上一轮独立验收指出的问题进行定向修复与验证（严禁敷衍或跳过实测）：',
      lastReview ? `\n【上一轮验收反馈】\n${lastReview.text}` : '',
      userNote ? `\n【用户补充返工要求】\n${userNote}` : '',
    ].filter(Boolean).join('\n');

    const controller = new AbortController();
    this.activeControllers.set(thread.id, controller);
    void this.executePipeline(thread, feedbackPrompt, priorHistory, undefined, undefined, controller, true);
    return thread;
  }

  resumeThread(threadId: string, extraInstruction = '', extendRounds = 2): PipelineThread {
    const thread = this.getThread(threadId);
    if (this.activeControllers.has(thread.id) || thread.status === 'running') {
      throw new StudioError(409, '当前线程正在运行中');
    }
    if (thread.status !== 'waiting_human' && thread.status !== 'needs_rework' && thread.status !== 'failed' && thread.status !== 'cancelled') {
      throw new StudioError(400, '当前线程不处于挂起、待返工或中断状态，无需恢复');
    }
    if (thread.mode === 'chat') {
      const pending = thread.question?.status === 'interrupted' ? '上次服务中断时尚未回答的问题：' + thread.question.question + '。请重新提出仍需确认的问题，等待我的回答后继续。' : '请核对当前工作区，从上次中断处继续完成任务。';
      return this.sendMessage(thread.id, { text: extraInstruction.trim() || pending });
    }
    if (thread.mode === 'autopilot') {
      const plan = thread.autopilotPlan;
      if (!plan) {
        const original = thread.messages.findLast(message => message.role === 'user')?.text ?? '';
        return this.sendMessage(thread.id, { text: extraInstruction.trim() || original || '继续完成上次自动拆解任务' });
      }
      if (thread.stages.some(stage => stage.childThreadId && this.getThread(stage.childThreadId).status === 'running')) {
        throw new StudioError(409, '请先停止仍在运行的子会话，再继续自动拆解');
      }
      const note = extraInstruction.trim();
      if (note) {
        plan.requirementText += '\n\n【人工补充】\n' + note;
        thread.messages.push({ id: randomUUID(), role: 'user', kind: 'text', text: note, createdAt: Date.now() });
      }
      thread.status = 'running'; thread.lastError = null; thread.pauseReason = null; thread.interruptKind = null;
      thread.updatedAt = Date.now();
      const controller = new AbortController();
      this.activeControllers.set(thread.id, controller);
      this.emitThread(thread);
      void this.executeAutopilot(thread, plan.requirementText, buildConversationHistory(thread.messages), undefined, undefined, controller, true);
      return thread;
    }
    this.beginWorkItemExecution(thread);
    const autoCfg = thread.autoAdvance ?? resolveAutoAdvance(thread.mode);
    if (thread.round >= autoCfg.maxAutoRounds && extendRounds > 0) {
      thread.autoAdvance = {
        ...autoCfg,
        maxAutoRounds: Math.min(20, thread.round + Math.floor(extendRounds)),
      };
    }
    const interruptKind = thread.interruptKind ?? null;
    const currentStage = thread.currentStage ?? null;
    thread.stagnantRounds = 0;
    thread.lastReviewFingerprint = null;
    thread.pauseReason = null;
    thread.lastError = null;
    thread.interruptKind = null;
    thread.currentStage = null;

    // 验收阶段中断（工具故障 / 结论不明确 / 服务重启被标记为 cancelled）：
    // 代码已开发完成，只需重跑验收，不能当作返工意见，也不能重跑开发。
    const interruptedInReview = currentStage === 'antigravity_review' || currentStage === 'codex_review';
    if (interruptKind === 'review_tool_failure' || interruptKind === 'review_unknown' ||
        (interruptKind === 'cancelled' && interruptedInReview)) {
      const note = extraInstruction.trim();
      if (note) {
        thread.messages.push({
          id: randomUUID(),
          role: 'user',
          kind: 'text',
          text: `【人工补充】\n${note}`,
          createdAt: Date.now(),
        });
      }
      thread.status = 'running';
      thread.updatedAt = Date.now();
      const stages = buildStages(thread.mode, this.config.traeReview, this.config.devAgent);
      for (const st of stages) {
        if (st.id === 'codex_plan' || isDevStageId(st.id)) {
          st.status = 'skipped';
          st.summary = '沿用上一轮已完成的计划与开发结果，仅重跑独立验收';
        }
      }
      thread.stages = stages;
      this.emitThread(thread);
      const controller = new AbortController();
      this.activeControllers.set(thread.id, controller);
      void this.executePipeline(
        thread,
        '上一轮开发已完成，但独立验收未取得有效结论。请直接基于当前工作区代码重新执行独立验收。',
        buildConversationHistory(thread.messages),
        undefined,
        undefined,
        controller,
        true,
        true,
      );
      return thread;
    }

    // 中断发生在规划阶段：本轮计划尚未产出，必须重新执行规划（不能跳过规划直接开发）。
    if (currentStage === 'codex_plan') {
      const note = extraInstruction.trim();
      if (note) {
        thread.messages.push({
          id: randomUUID(),
          role: 'user',
          kind: 'text',
          text: `【人工补充】\n${note}`,
          createdAt: Date.now(),
        });
      }
      thread.status = 'running';
      thread.updatedAt = Date.now();
      thread.stages = buildStages(thread.mode, this.config.traeReview, this.config.devAgent);
      this.emitThread(thread);
      const controller = new AbortController();
      this.activeControllers.set(thread.id, controller);
      void this.executePipeline(
        thread,
        '上一轮在规划阶段中断，本轮计划尚未产出。请重新完成规划，再继续开发与独立验收。',
        buildConversationHistory(thread.messages),
        undefined,
        undefined,
        controller,
        false,
      );
      return thread;
    }

    const note = extraInstruction.trim() || (
      thread.status === 'failed' || thread.status === 'cancelled'
        ? '从上次中断位置继续完成开发与独立验收'
        : '人工确认放行，继续推进剩余返工与验收'
    );
    return this.reworkThread(threadId, note);
  }

  async pushThread(threadId: string, commitMessage?: string): Promise<PipelineThread> {
    const thread = this.getThread(threadId);
    if (thread.status === 'running') throw new StudioError(409, '请等待流水线运行结束后再推送');
    if (thread.mode !== 'chat' && thread.reviewDecision !== 'PASS') {
      throw new StudioError(400, '流水线尚未通过独立验收，禁止直接推送');
    }
    if (!thread.gitBaseline) {
      throw new StudioError(400, '该线程缺少任务开始时的 Git 基线，无法确认改动归属，已停止提交推送');
    }
    if (!thread.reviewedPaths || thread.reviewedPaths.length === 0) {
      throw new StudioError(400, '该线程没有记录到本轮审阅过的改动，无法确认交付范围，已停止提交推送');
    }
    const res = await commitAndPush(thread.cwd, commitMessage ?? thread.title, undefined, {
      baseline: thread.gitBaseline,
      allowPaths: thread.reviewedPaths,
      reviewedHashes: thread.reviewedHashes ?? null,
    });
    thread.messages.push({
      id: randomUUID(),
      role: 'system',
      kind: 'stage_result',
      actor: 'Jws',
      title: 'Git 提交与推送完成',
      text: `已提交 ${res.commit} 并推送到上游分支 \`${res.upstream}\`（${res.committedPaths.length} 个文件）\n${res.output}`,
      createdAt: Date.now(),
    });
    thread.updatedAt = Date.now();
    this.emitThread(thread);
    const diff = await collectWorkspaceDiff(thread.cwd, undefined, { baseline: thread.gitBaseline ?? null }).catch(() => null);
    if (diff) this.monitor.emit('diff', diff);
    return thread;
  }

  private emitWorkspaceFileChange(
    thread: PipelineThread,
    path: string,
    action: 'write' | 'edit' | 'cmd',
  ): void {
    this.monitor.emit('workspace_file', {
      projectId: thread.projectId,
      threadId: thread.id,
      cwd: thread.cwd,
      path,
      action,
      at: Date.now(),
    });
  }

  private applyToolEvent(
    thread: PipelineThread,
    toolEvents: NonNullable<ThreadMessage['toolEvents']>,
    ev: { kind: string; name?: string; path?: string; action?: 'write' | 'edit' | 'cmd'; text: string; error?: boolean },
  ): void {
    if (ev.kind === 'tool_start') {
      toolEvents.push({
        name: ev.name ?? 'tool',
        status: 'running',
        detail: ev.text,
        ...(ev.path ? { path: ev.path } : {}),
        ...(ev.action ? { action: ev.action } : {}),
      });
      this.monitor.emit('thread', thread);
    } else if (ev.kind === 'tool_done') {
      const target = [...toolEvents].reverse().find(t => t.name === (ev.name ?? 'tool') && t.status === 'running');
      if (target) {
        target.status = ev.error ? 'error' : 'done';
        target.detail = ev.text;
        if (ev.path) target.path = ev.path;
        if (ev.action) target.action = ev.action;
      }
      this.monitor.emit('thread', thread);
      if (!ev.error && ev.path && (ev.action === 'write' || ev.action === 'edit')) {
        this.emitWorkspaceFileChange(thread, ev.path, ev.action);
      }
    }
  }

  /** 从 parentId 逐层上溯，返回最多 N 层祖先（由远到近）与被省略的更早层数。*/
  private collectAncestors(thread: PipelineThread): { ancestors: PipelineThread[]; omitted: number } {
    const ancestors: PipelineThread[] = [];
    const seen = new Set<string>([thread.id]);
    let cursor = thread.parentId ?? null;
    let omitted = 0;
    while (cursor && !seen.has(cursor)) {
      seen.add(cursor);
      const parent = this.threads.get(cursor);
      if (!parent) break;
      if (ancestors.length < MAX_INHERITED_ANCESTOR_DEPTH) ancestors.unshift(parent);
      else omitted += 1;
      cursor = parent.parentId ?? null;
    }
    return { ancestors, omitted };
  }

  private async generateAndCacheThreadSummary(
    target: PipelineThread,
    opts?: { force?: boolean; fallbackModel?: string; signal?: AbortSignal },
  ): Promise<ThreadContextSummary | null> {
    const usable = getUsableSummaryMessages(target.messages);
    if (usable.length === 0) {
      if (target.contextSummary) {
        target.contextSummary = null;
        this.emitThread(target);
      }
      return null;
    }
    if (
      !opts?.force &&
      target.contextSummary &&
      target.contextSummary.messageCount === usable.length &&
      target.status !== 'running'
    ) {
      return target.contextSummary;
    }

    const digest = buildConversationDigestForSummary(target);
    const prompt = [
      `请先全面总结母对话「${target.title}」（所属大任务：${target.projectName}，共 ${usable.length} 条有效记录）的核心内容，供下游子会话承接全部关键上下文。`,
      '请按以下 4 点精炼输出（使用中文 Markdown 列表，总长度控制在 600 字以内，只陈述真实出现过的目标、结论、文件名与约束）：',
      '1. 核心目标与关键约束',
      '2. 已确认的方案与结论',
      '3. 已落盘的文件/产物与验证情况',
      '4. 尚未解决或待后续子会话接续的事项',
      '',
      '【母对话完整记录】',
      digest,
    ].join('\n');

    const out = await this.runDeepSeek({
      cwd: target.cwd,
      threadId: target.id, projectId: target.projectId,
      prompt,
      model: target.model || opts?.fallbackModel || this.config.defaultModel,
      disableTools: true,
      signal: opts?.signal,
      systemPrompt:
        '你是 Jws Studio 的母对话记忆总结总控。你的职责是将整个母对话压缩为准确、高密度的中文 Markdown 要点摘要，以便子会话完整继承前期决策，不遗漏关键约定与约束。请只输出中文 Markdown 要点（不要输出 JSON，不要有多余寒暄），禁止编造未发生的事实。',
    });

    const summaryText = out.finalResponse.trim().slice(0, 2400) || buildFallbackThreadDigest(target, usable);
    const summary: ThreadContextSummary = {
      text: summaryText,
      messageCount: usable.length,
      updatedAt: Date.now(),
    };
    if (target.status !== 'running') {
      target.contextSummary = summary;
      target.updatedAt = Date.now();
      this.emitThread(target);
    }
    return summary;
  }

  async summarizeThread(id: string, force = true): Promise<PipelineThread> {
    const target = this.getThread(id);
    if (target.status === 'running' || this.activeControllers.has(target.id)) {
      throw new StudioError(409, '会话正在运行中，请稍候完成后再总结');
    }
    await this.generateAndCacheThreadSummary(target, { force, fallbackModel: target.model });
    return target;
  }

  private async prepareInheritedParentContext(
    thread: PipelineThread,
    controller: AbortController,
    onStatus?: (text: string) => void,
  ): Promise<string> {
    const { ancestors, omitted } = this.collectAncestors(thread);
    if (ancestors.length === 0 && omitted === 0) return '';

    const blocks: string[] = [];
    if (omitted > 0) {
      blocks.push(
        `\n【继承说明】本会话上游还有 ${omitted} 层更早的母对话，超出单次继承深度上限（${MAX_INHERITED_ANCESTOR_DEPTH} 层），未纳入本次上下文。若需要其结论，请在当前会话中明确提及或引用。`,
      );
    }
    for (const ancestor of ancestors) {
      if (controller.signal.aborted) throw new Error('任务已取消');
      const usable = getUsableSummaryMessages(ancestor.messages);
      if (usable.length === 0) continue;
      const needsRefresh =
        !ancestor.contextSummary ||
        ancestor.contextSummary.messageCount !== usable.length ||
        ancestor.status === 'running';
      if (needsRefresh) {
        onStatus?.(`正在首先总结母对话「${ancestor.title}」的内容…`);
      }
      const summary = await this.generateAndCacheThreadSummary(ancestor, {
        fallbackModel: thread.model,
        signal: controller.signal,
      });
      if (summary) {
        blocks.push(
          `\n【母对话「${ancestor.title}」内容总结（基于 ${summary.messageCount} 条记录）】\n${summary.text}`,
        );
      }
    }

    const directParent = ancestors[ancestors.length - 1];
    if (directParent) {
      const recentSnippets = buildRecentParentSnippets(directParent);
      if (recentSnippets) blocks.push(recentSnippets);
    }
    return blocks.join('\n');
  }

  private async executeChat(
    thread: PipelineThread,
    text: string,
    history: Array<{ role: 'user' | 'assistant'; content: string }>,
    doc: AttachedDocument | undefined,
    refs: ReferencedHubItem[] | undefined,
    controller: AbortController,
  ): Promise<void> {
    const isPlaceholderText = (value: string): boolean =>
      !value.trim() ||
      value === '正在首先总结母对话内容并检索工作区…' ||
      value === '正在思考并检索工作区…' ||
      value === '已完成母对话内容总结，正在结合工作区继续分析…' ||
      value === '已收到回答，正在继续执行…';

    let assistantMsg: ThreadMessage = {
      id: randomUUID(),
      role: 'assistant',
      kind: 'text',
      actor: 'DeepSeek',
      title: 'DeepSeek',
      text: thread.parentId ? '正在首先总结母对话内容并检索工作区…' : '正在思考并检索工作区…',
      createdAt: Date.now(),
      toolEvents: [],
    };
    thread.messages.push(assistantMsg);
    this.emitThread(thread);

    let streamed = '';
    const ensureTrailingAssistantMsg = (nextPlaceholder = '已收到回答，正在继续执行…'): ThreadMessage => {
      if (thread.messages.at(-1)?.id === assistantMsg.id) {
        return assistantMsg;
      }
      // 中途触发了交互问答（thread.messages 末尾已追加提问与用户回答）：
      // 先收口旧的助手占位消息，再在用户回答之后新建一条助手消息，避免最终回复穿越回问答前面。
      const hadTools = (assistantMsg.toolEvents?.length ?? 0) > 0;
      if (!hadTools && isPlaceholderText(assistantMsg.text)) {
        const idx = thread.messages.findIndex(m => m.id === assistantMsg.id);
        if (idx >= 0) thread.messages.splice(idx, 1);
      } else if (isPlaceholderText(assistantMsg.text)) {
        assistantMsg.text = '已完成前期检查并发起交互问答。';
      }
      assistantMsg = {
        id: randomUUID(),
        role: 'assistant',
        kind: 'text',
        actor: 'DeepSeek',
        title: 'DeepSeek',
        text: nextPlaceholder,
        createdAt: Date.now(),
        toolEvents: [],
      };
      streamed = '';
      thread.messages.push(assistantMsg);
      this.emitThread(thread);
      return assistantMsg;
    };

    try {
      const parentContext = await this.prepareInheritedParentContext(thread, controller, statusText => {
        assistantMsg.text = statusText;
        this.monitor.emit('thread', thread);
      });
      if (parentContext && !streamed) {
        assistantMsg.text = '已完成母对话内容总结，正在结合工作区继续分析…';
        this.monitor.emit('thread', thread);
      }

      const localIntents = matchLocalProjectAgentIntents(this.config.projectsRoot, text, thread.cwd, 3);
      const localAgentsCatalog = discoverLocalProjectAgents(this.config.projectsRoot).filter(
        a => resolve(a.cwd).toLowerCase() !== resolve(thread.cwd).toLowerCase(),
      );
      const localRoutingBlock = localIntents.length === 1
        ? [
            '\n【意图识别 · 已自动匹配本地专职项目 Agent】',
            `检测到用户意图（命中关键词：${localIntents[0]!.matchedKeywords.join('、')}）直接对应本地已有专职项目「${localIntents[0]!.agent.id}」（目录：${localIntents[0]!.agent.cwd}；定位：${localIntents[0]!.agent.summary}）。`,
            `请勿在当前目录从零编造或绕过该项目，请优先调用工具 invoke_local_agent(target="${localIntents[0]!.agent.id}", task=...) 唤醒该本地项目 Agent 按其 AGENTS.md 与专属技能执行，并基于真实执行结果向用户汇报。`,
          ].join('\n')
        : localIntents.length > 1
          ? [
              '\n【意图识别 · 匹配到多个相关本地项目 Agent】',
              ...localIntents.map(
                (item, idx) =>
                  `${String(idx + 1)}. ${item.agent.id}（${item.agent.hasAgentsDoc ? '含 AGENTS.md 专职规范' : '本地项目'} · 命中：${item.matchedKeywords.join('、')}）：${item.agent.summary}`,
              ),
              `优先唤醒排在首位且带 AGENTS.md 规范的「${localIntents[0]!.agent.id}」（invoke_local_agent(target="${localIntents[0]!.agent.id}", task=...)）；若任务边界不明确，先用 ask_user 请用户确认使用哪一个本地项目。`,
            ].join('\n')
          : localAgentsCatalog.length > 0
            ? `\n【可按需唤醒的本地专职项目 Agent】${localAgentsCatalog.slice(0, 10).map(a => `${a.id}（${a.summary.slice(0, 28)}）`).join('；')}。若用户需求属于以上项目范畴，可调用 invoke_local_agent 唤醒对应项目处理。`
            : '';

      const prompt = [
        `你处于 Jws Studio 大任务「${thread.projectName}」（工作目录：${thread.cwd}）中的对话会话「${thread.title}」。请自然清晰地与用户交流；如果涉及仓库文件、文档、代码改动或产品演示页面，请基于真实读取的工具结果作答，简体中文回复。`,
        localRoutingBlock,
        parentContext,
        refs?.length ? `\n【引用资料】\n${refs.map(r => `- ${r.title}: ${r.summary}`).join('\n')}` : '',
        StudioService.docPromptBlock(doc, '附带需求文档'),
        `\n【用户输入】\n${text}`,
      ].filter(Boolean).join('\n');

      const out = await this.runDeepSeek({
        cwd: thread.cwd,
        threadId: thread.id, projectId: thread.projectId,
        prompt,
        history,
        model: thread.model,
        images: StudioService.imagesOf(doc),
        signal: controller.signal,
        onEvent: ev => {
          if (ev.kind === 'delta') {
            const target = ensureTrailingAssistantMsg();
            streamed += ev.text;
            target.text = streamed;
            this.monitor.emit('thread', thread);
          } else if (ev.kind === 'tool_start' || ev.kind === 'tool_done') {
            if (ev.kind === 'tool_done' && ev.name === 'ask_user') {
              // ask_user 的结束事件归属提问前的那条助手记录，不提前开空壳回复。
              this.applyToolEvent(thread, assistantMsg.toolEvents!, ev);
            } else {
              const target = ensureTrailingAssistantMsg();
              this.applyToolEvent(thread, target.toolEvents!, ev);
            }
          } else if (ev.kind === 'status') {
            const target = ensureTrailingAssistantMsg(ev.text);
            if (!streamed) {
              target.text = ev.text;
              this.monitor.emit('thread', thread);
            }
          }
        },
      });
      const finalTarget = ensureTrailingAssistantMsg();
      finalTarget.text = out.finalResponse.trim() || streamed || '（已完成执行，无文本输出）';
      if (out.truncated) {
        thread.status = 'waiting_human';
        thread.interruptKind = 'dev_truncated';
        thread.pauseReason = out.stopReason === 'step_limit'
          ? `已执行 ${out.stepsUsed ?? '本轮上限'} 轮，并用掉 ${out.continuationsUsed ?? 0} 次自动续接，任务尚未收尾；可继续执行剩余工作`
          : '模型输出被截断，当前结果不完整；可继续执行剩余工作';
        thread.lastError = thread.pauseReason;
      } else {
        thread.status = 'completed';
        thread.pauseReason = null;
        thread.interruptKind = null;
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : 'DeepSeek 执行失败';
      const errTarget = ensureTrailingAssistantMsg(message);
      errTarget.kind = 'error';
      errTarget.text = message;
      thread.status = controller.signal.aborted ? 'cancelled' : 'failed';
      thread.lastError = message;
    } finally {
      this.activeControllers.delete(thread.id);
      thread.updatedAt = Date.now();
      this.emitThread(thread);
      const diff = await collectWorkspaceDiff(thread.cwd, undefined, { baseline: thread.gitBaseline ?? null }).catch(() => null);
      if (diff) this.monitor.emit('diff', diff);
    }
  }

  private async executeAutopilot(
    thread: PipelineThread,
    requirementText: string,
    history: Array<{ role: 'user' | 'assistant'; content: string }>,
    doc: AttachedDocument | undefined,
    refs: ReferencedHubItem[] | undefined,
    controller: AbortController,
    resume = false,
  ): Promise<void> {
    const r = thread.round;
    const restoring = resume && Boolean(thread.autopilotPlan);
    class IncompleteAutopilotError extends Error {}
    const childList: PipelineThread[] = [];
    const setStage = (id: StageId, patch: Partial<StageRecord>) => {
      const st = thread.stages.find(s => s.id === id);
      if (st) Object.assign(st, patch);
      thread.updatedAt = Date.now();
      this.emitThread(thread);
    };

    const pushStageLive = (
      id: StageId,
      text: string,
      toolList?: NonNullable<ThreadMessage['toolEvents']>,
      ev?: Parameters<NonNullable<Parameters<PipelineRunners['runDeepSeek']>[0]['onEvent']>>[0],
    ) => {
      const st = thread.stages.find(s => s.id === id);
      if (!st) return;
      const clean = text.trim();
      if (clean) {
        st.liveText = clean.slice(-240);
        const logs = st.liveLogs ?? (st.liveLogs = []);
        if (logs[logs.length - 1] !== clean.slice(0, 220)) {
          logs.push(clean.slice(0, 220));
          if (logs.length > 30) logs.splice(0, logs.length - 30);
        }
      }
      if (toolList && ev && (ev.kind === 'tool_start' || ev.kind === 'tool_done')) {
        this.applyToolEvent(thread, toolList, ev);
        st.toolEvents = toolList.slice(0, 40);
      }
      this.monitor.emit('thread', thread);
    };

    try {
      let decomposed: { overview: string; tasks: DecomposedTaskSpec[] };
      let decomposeMsg: ThreadMessage;
      if (restoring) {
        decomposed = thread.autopilotPlan!;
        decomposeMsg = thread.messages.findLast(message => message.title === '任务拆解总控 · 规划子任务树') ?? { id: randomUUID(), role: 'assistant', kind: 'stage_result', text: '', createdAt: Date.now() };
      } else {
        setStage('autopilot_decompose', {
          status: 'running',
          startedAt: Date.now(),
          liveText: '正在分析目标并自动拆解子任务树…',
        });

        decomposeMsg = {
          id: randomUUID(),
          role: 'assistant',
          kind: 'stage_result',
          actor: 'DeepSeek',
          title: '任务拆解总控 · 规划子任务树',
          text: '正在拆解任务并规划从零构建步骤…',
          createdAt: Date.now(),
        };
        thread.messages.push(decomposeMsg);
        this.emitThread(thread);

        const parentContext = await this.prepareInheritedParentContext(thread, controller, statusText => {
          setStage('autopilot_decompose', { liveText: statusText });
        });

        const decomposePrompt = [
          '请将用户派发的大任务自动拆解为 3~4 个按顺序递进的子任务节点，用于实时开发演播（从无到有逐步呈现成品）。',
          '重要规范：',
          '1. 如果任务可以做出 Web 界面 / 工具 / 游戏 / 可视化 / 产品原型，必须在第 1 步或第 2 步就尽快生成可直接在浏览器运行预览的 HTML 页面（推荐 `index.html` + 相对路径的 `./style.css` / `./app.js` 或单文件离线零外部 CDN 依赖的完整 HTML），并在后续步骤中逐步演化功能、交互和视觉质感。',
          '2. 仅输出 JSON 对象（不要调工具），格式严格如下：',
          '{"overview":"一句话整体架构思路","tasks":[{"title":"1. 方案与初始原型","goal":"详细说明该步落盘的文档、基础结构与初始可预览界面"},{"title":"2. 核心能力实现","goal":"..."},{"title":"3. 视觉交互与校验交付","goal":"..."}]}',
          '',
          `【工作区目录】${thread.cwd}`,
          parentContext,
          `【大任务目标】\n${requirementText}`,
          refs?.length ? `\n【引用资料】\n${refs.map(item => `- ${item.title}: ${item.summary}`).join('\n')}` : '',
          StudioService.docPromptBlock(doc, '附件文档'),
        ].filter(Boolean).join('\n');

        let streamedPlan = '';
        const planOut = await this.runDeepSeek({
          cwd: thread.cwd,
          threadId: thread.id, projectId: thread.projectId,
          prompt: decomposePrompt,
          history,
          model: thread.model,
          images: StudioService.imagesOf(doc),
          disableTools: true,
          signal: controller.signal,
          systemPrompt: '你是 Jws Studio 的自动任务拆解总控，只输出严格 JSON（包含 overview 与 tasks 数组），不要输出多余闲聊。',
          onEvent: ev => {
            if (ev.kind === 'delta') {
              streamedPlan += ev.text;
              const st = thread.stages.find(s => s.id === 'autopilot_decompose');
              if (st) {
                st.liveText = '正在规划子任务与交付节奏…';
                this.monitor.emit('thread', thread);
              }
            }
          },
        });

        if (planOut.truncated) throw new IncompleteAutopilotError('任务拆解输出被截断，计划尚未完整生成，可继续执行以重新规划');
        decomposed = parseDecomposedPlan(planOut.finalResponse || streamedPlan, requirementText);
        thread.autopilotPlan = { ...decomposed, requirementText };
        this.emitThread(thread);
      }
      const stepEntries: Array<{ step: DecomposedTaskSpec; stageId: StageId; child: PipelineThread }> = [];

      for (let i = 0; i < decomposed.tasks.length; i++) {
        const stepSpec = decomposed.tasks[i]!;
        const stageId = `autopilot_step_${i + 1}` as StageId;
        const priorStage = restoring ? thread.stages.find(stage => stage.id === stageId) : undefined;
        const child = priorStage ? this.getThread(priorStage.childThreadId ?? '') : this.createThread({
          projectId: thread.projectId,
          parentId: thread.id,
          cwd: thread.cwd,
          title: stepSpec.title,
          mode: 'chat',
          model: thread.model,
        });
        if (child.parentId !== thread.id || child.projectId !== thread.projectId) throw new StudioError(409, '子任务归属不一致，已停止继续');
        childList.push(child);
        if (!priorStage) thread.stages.push({
          id: stageId,
          actor: 'DeepSeek',
          title: stepSpec.title,
          status: 'pending',
          startedAt: null,
          finishedAt: null,
          summary: '',
          artifactName: null,
          childThreadId: child.id,
        });
        stepEntries.push({ step: stepSpec, stageId, child });
      }

      const planMarkdown = [
        `### 任务拆解方案 (第 ${r} 轮)`,
        decomposed.overview,
        '',
        ...stepEntries.map((entry, idx) => `- **${idx + 1}. ${entry.step.title}**：${entry.step.goal.replace(/\s+/gu, ' ').slice(0, 140)}`),
      ].join('\n');

      const planArtifact = `01-autopilot-plan-r${r}.md`;
      this.saveArtifact(thread, planArtifact, '任务自动拆解方案', planMarkdown, 'autopilot_decompose');
      decomposeMsg.text = planMarkdown;
      decomposeMsg.artifactName = planArtifact;

      setStage('autopilot_decompose', {
        status: 'completed',
        finishedAt: Date.now(),
        summary: `已自动拆出 ${stepEntries.length} 个子任务节点`,
        artifactName: planArtifact,
        liveText: undefined,
      });

      const completedNotes: string[] = [];
      const touchedFiles = new Set<string>();

      for (let idx = 0; idx < stepEntries.length; idx++) {
        if (controller.signal.aborted) throw new Error('任务已由用户取消');

        const { step, stageId, child } = stepEntries[idx]!;
        if (restoring && thread.stages.find(stage => stage.id === stageId)?.status === 'completed') {
          const previous = child.messages.findLast(message => message.role === 'assistant' && message.kind !== 'error' && message.kind !== 'question')?.text ?? '';
          completedNotes.push('- ' + step.title + ': ' + previous.slice(0, 260).replace(/\s+/gu, ' '));
          for (const message of child.messages) for (const event of message.toolEvents ?? []) {
            if (event.status === 'done' && event.path && (event.action === 'write' || event.action === 'edit')) touchedFiles.add(event.path);
          }
          continue;
        }
        const childHistory = buildConversationHistory(child.messages);
        child.lastError = null; child.pauseReason = null; child.interruptKind = null;
        setStage(stageId, {
          status: 'running',
          startedAt: Date.now(),
          finishedAt: null,
          liveText: `正在推进子会话「${step.title}」…`,
        });

        child.status = 'running';
        child.updatedAt = Date.now();
        child.messages.push({
          id: randomUUID(),
          role: 'user',
          kind: 'text',
          text: `【子任务目标】\n${step.goal}`,
          createdAt: Date.now(),
        });
        const childReply: ThreadMessage = {
          id: randomUUID(),
          role: 'assistant',
          kind: 'text',
          actor: 'DeepSeek',
          title: 'DeepSeek',
          text: `正在执行「${step.title}」…`,
          createdAt: Date.now(),
          toolEvents: [],
        };
        child.messages.push(childReply);
        this.emitThread(child);

        const stepPrompt = [
          `你正在推进大任务「${thread.projectName}」中的第 ${idx + 1}/${stepEntries.length} 步子任务：【${step.title}】。`,
          `工作目录：${thread.cwd}`,
          '',
          `【原始总任务】\n${requirementText}`,
          `【全局拆解概览】\n${decomposed.overview}`,
          completedNotes.length > 0 ? `\n【前序步骤已完成】\n${completedNotes.join('\n')}` : '',
          touchedFiles.size > 0 ? `\n【目前工作区已生成/修改的文件】\n${[...touchedFiles].join(', ')}` : '',
          `\n【本步具体交付要求】\n${step.goal}`,
          '',
          '执行说明：',
          '- 请直接调用工具 `write_file` / `edit_file` / `read_file` / `run_command` 实实在在落盘文件与代码。',
          '- 若生成 Web / 产品演示页面，优先使用纯本机相对路径资源或自包含 HTML/CSS/JS（不依赖无法访问的外网 CDN），以便工作台右侧「产品演示」面板立即交互展示。',
          '- 完成后简明汇报你落盘了哪些文件、运行了什么检查、当前效果如何。',
        ].filter(Boolean).join('\n');

        let childStreamed = '';
        try {
          const stepOut = await this.runDeepSeek({
            cwd: child.cwd,
            threadId: child.id, projectId: child.projectId,
            prompt: stepPrompt,
            history: childHistory,
            model: thread.model,
            signal: controller.signal,
            onEvent: ev => {
              if (ev.kind === 'delta') {
                childStreamed += ev.text;
                childReply.text = childStreamed;
                const st = thread.stages.find(s => s.id === stageId);
                if (st) st.liveText = childStreamed.trim().slice(-140);
                this.monitor.emit('thread', child);
                this.monitor.emit('thread', thread);
              } else if (ev.kind === 'tool_start' || ev.kind === 'tool_done') {
                this.applyToolEvent(child, childReply.toolEvents!, ev);
                if (ev.kind === 'tool_done' && ev.path && (ev.action === 'write' || ev.action === 'edit')) {
                  touchedFiles.add(ev.path);
                  void collectWorkspaceDiff(child.cwd, undefined, { baseline: child.gitBaseline ?? null, ownership: 'snapshot' }).then(d => this.monitor.emit('diff', d)).catch(() => {});
                }
                const st = thread.stages.find(s => s.id === stageId);
                if (st) {
                  st.liveText = ev.text;
                  this.monitor.emit('thread', thread);
                }
              } else if (ev.kind === 'status' && !childStreamed) {
                childReply.text = ev.text;
                this.monitor.emit('thread', child);
              }
            },
          });

          const stepFinal = stepOut.finalResponse.trim() || childStreamed || '已完成本步骤。';
          childReply.text = stepFinal;
          if (stepOut.truncated) {
            const reason = '子任务「' + step.title + '」用完执行额度或输出被截断，尚未收尾；后续步骤已暂停，可继续当前子任务';
            child.status = 'waiting_human'; child.interruptKind = 'dev_truncated'; child.pauseReason = reason; child.lastError = reason;
            child.updatedAt = Date.now(); this.emitThread(child);
            const partial = '0' + (idx + 2) + '-step-r' + r + '.md';
            this.saveArtifact(thread, partial, step.title + '（未完成）', stepFinal, stageId);
            setStage(stageId, { status: 'failed', finishedAt: Date.now(), summary: reason, artifactName: partial, liveText: undefined });
            thread.currentStage = stageId;
            throw new IncompleteAutopilotError(reason);
          }
          child.status = 'completed';
          child.updatedAt = Date.now();
          this.emitThread(child);

          const stepArtifact = `0${idx + 2}-step-r${r}.md`;
          this.saveArtifact(thread, stepArtifact, step.title, stepFinal, stageId);
          setStage(stageId, {
            status: 'completed',
            finishedAt: Date.now(),
            summary: stepFinal.slice(0, 140).replace(/\s+/gu, ' '),
            artifactName: stepArtifact,
            liveText: undefined,
          });
          thread.messages.push({
            id: randomUUID(),
            role: 'assistant',
            kind: 'stage_result',
            actor: 'DeepSeek',
            title: `完成子任务 ${idx + 1}/${stepEntries.length} · ${step.title}`,
            text: stepFinal,
            artifactName: stepArtifact,
            toolEvents: childReply.toolEvents?.slice(0, 40),
            createdAt: Date.now(),
          });
          completedNotes.push(`- ${step.title}: ${stepFinal.slice(0, 260).replace(/\s+/gu, ' ')}`);
          this.emitThread(thread);
        } catch (stepErr) {
          if (stepErr instanceof IncompleteAutopilotError) throw stepErr;
          const msg = stepErr instanceof Error ? stepErr.message : '子任务执行失败';
          childReply.kind = 'error';
          childReply.text = msg;
          child.status = controller.signal.aborted ? 'cancelled' : 'failed';
          child.lastError = msg;
          child.updatedAt = Date.now();
          this.emitThread(child);
          throw stepErr;
        }
      }

      const finalDiff = await collectWorkspaceDiff(thread.cwd, undefined, { baseline: thread.gitBaseline ?? null }).catch(() => null);
      if (finalDiff) this.monitor.emit('diff', finalDiff);

      thread.status = 'completed';
      thread.pauseReason = null; thread.interruptKind = null; thread.currentStage = null;
      thread.messages.push({
        id: randomUUID(),
        role: 'assistant',
        kind: 'stage_result',
        actor: 'DeepSeek',
        title: `全部 ${stepEntries.length} 步自动拆解交付已完成`,
        text: [
          `已按自动拆解树完成 ${stepEntries.length} 个子任务。`,
          touchedFiles.size > 0 ? `- 共写入/更新 ${touchedFiles.size} 个文件：${[...touchedFiles].map(f => `\`${f}\``).join('、')}` : '',
          '- 可直接在右侧查看实时生成的代码、文档与交互式「产品演示」。',
        ].filter(Boolean).join('\n'),
        createdAt: Date.now(),
      });
      this.emitThread(thread);
    } catch (error) {
      const msg = error instanceof Error ? error.message : '自动拆解执行失败';
      const aborted = controller.signal.aborted;
      const incomplete = error instanceof IncompleteAutopilotError;
      thread.status = aborted ? 'cancelled' : incomplete ? 'waiting_human' : 'failed';
      thread.pauseReason = incomplete ? msg : null;
      thread.interruptKind = incomplete ? 'dev_truncated' : aborted ? 'cancelled' : 'error';
      thread.lastError = msg;
      for (const st of thread.stages) {
        if (st.status === 'running' || (aborted && st.status === 'pending')) {
          st.status = 'failed';
          st.finishedAt = Date.now();
          st.liveText = undefined;
        }
      }
      for (const child of childList) {
        if (child.status === 'running') {
          child.status = aborted ? 'cancelled' : 'failed';
          child.lastError = msg;
          child.updatedAt = Date.now();
          this.emitThread(child);
        }
      }
      thread.messages.push({
        id: randomUUID(),
        role: 'system',
        kind: 'error',
        actor: 'Jws',
        title: aborted ? '已中止自动拆解' : incomplete ? '自动拆解未收尾 · 可继续执行' : '自动拆解中断',
        text: msg,
        createdAt: Date.now(),
      });
      this.emitThread(thread);
    } finally {
      this.activeControllers.delete(thread.id);
    }
  }

  private async executePipeline(
    thread: PipelineThread,
    requirementText: string,
    history: Array<{ role: 'user' | 'assistant'; content: string }>,
    doc: AttachedDocument | undefined,
    refs: ReferencedHubItem[] | undefined,
    controller: AbortController,
    isRework: boolean,
    reviewOnly = false,
  ): Promise<void> {
    // 任务开始时记录 Git 基线：后续交付只允许提交基线之后产生的改动。
    if (!isRework) {
      thread.gitBaseline = await captureGitBaseline(thread.cwd).catch(() => null);
      if (controller.signal.aborted) return;
      if (thread.workItem) {
        try { thread.workItem.inputHashes = this.workItems.trustedInputHashes(thread.workItem.id); }
        catch (error) {
          thread.status = 'failed'; thread.lastError = error instanceof Error ? error.message : '工作项输入版本无法核对';
          this.emitThread(thread); this.activeControllers.delete(thread.id); return;
        }
      }
      thread.reviewedPaths = [];
      thread.reviewedHashes = undefined;
    }

    const setStage = (id: StageId, patch: Partial<StageRecord>) => {
      const st = thread.stages.find(s => s.id === id);
      if (st) Object.assign(st, patch);
      thread.updatedAt = Date.now();
      this.emitThread(thread);
    };

    const pushStageLive = (
      id: StageId,
      text: string,
      toolList?: NonNullable<ThreadMessage['toolEvents']>,
      ev?: Parameters<NonNullable<Parameters<PipelineRunners['runDeepSeek']>[0]['onEvent']>>[0],
    ) => {
      const st = thread.stages.find(s => s.id === id);
      if (!st) return;
      const clean = text.trim();
      if (clean) {
        st.liveText = clean.slice(-240);
        const logs = st.liveLogs ?? (st.liveLogs = []);
        if (logs[logs.length - 1] !== clean.slice(0, 220)) {
          logs.push(clean.slice(0, 220));
          if (logs.length > 30) logs.splice(0, logs.length - 30);
        }
      }
      if (toolList && ev && (ev.kind === 'tool_start' || ev.kind === 'tool_done')) {
        this.applyToolEvent(thread, toolList, ev);
        st.toolEvents = toolList.slice(0, 40);
      }
      this.monitor.emit('thread', thread);
    };

    const prepareNextAutoRound = (reviewActor: 'Antigravity' | 'Codex' | 'Trae', reviewText: string): string | null => {
      const autoCfg = thread.autoAdvance ?? resolveAutoAdvance(thread.mode);
      const fp = reviewFingerprint(reviewText);
      if (thread.lastReviewFingerprint && thread.lastReviewFingerprint === fp) {
        thread.stagnantRounds = (thread.stagnantRounds ?? 1) + 1;
      } else {
        thread.lastReviewFingerprint = fp;
        thread.stagnantRounds = 1;
      }

      if (!autoCfg.enabled) {
        thread.reviewDecision = 'REWORK';
        thread.status = 'needs_rework';
        this.emitThread(thread);
        return null;
      }

      if ((thread.stagnantRounds ?? 0) >= autoCfg.maxStagnantRounds) {
        const reason = `${reviewActor} 连续 ${thread.stagnantRounds} 轮指出相同问题，触发停滞保护，已暂停等待人工介入`;
        thread.reviewDecision = 'REWORK';
        thread.status = 'waiting_human';
        thread.pauseReason = reason;
        thread.messages.push({
          id: randomUUID(),
          role: 'system',
          kind: 'text',
          actor: 'Jws',
          title: '触发停滞保护 · 等待人工介入',
          text: reason,
          createdAt: Date.now(),
        });
        this.emitThread(thread);
        return null;
      }

      if (thread.round >= autoCfg.maxAutoRounds) {
        const reason = `已自动推进 ${thread.round}/${autoCfg.maxAutoRounds} 轮仍未通过 ${reviewActor} 验收，已暂停等待人工确认`;
        thread.reviewDecision = 'REWORK';
        thread.status = 'waiting_human';
        thread.pauseReason = reason;
        thread.messages.push({
          id: randomUUID(),
          role: 'system',
          kind: 'text',
          actor: 'Jws',
          title: '达到自动推进上限 · 等待人工介入',
          text: reason,
          createdAt: Date.now(),
        });
        this.emitThread(thread);
        return null;
      }

      thread.round += 1;
      thread.reviewDecision = null;
      thread.pauseReason = null;
      const nextStages = buildStages(thread.mode === 'chat' ? 'pipeline' : thread.mode, this.config.traeReview, this.config.devAgent);
      const nextPlan = nextStages.find(s => s.id === 'codex_plan');
      if (nextPlan) {
        nextPlan.status = 'skipped';
        nextPlan.summary = `自动推进第 ${thread.round} 轮：沿用既有计划并根据 ${reviewActor} 意见返工`;
      }
      thread.stages = nextStages;
      thread.messages.push({
        id: randomUUID(),
        role: 'system',
        kind: 'text',
        actor: 'Jws',
        title: `自动推进第 ${thread.round}/${autoCfg.maxAutoRounds} 轮返工`,
        text: `${reviewActor} 验收未通过，Harness 已自动将验收反馈回传给 DeepSeek 继续修复。`,
        createdAt: Date.now(),
      });
      this.emitThread(thread);

      return [
        `请根据上一轮 ${reviewActor} 独立验收指出的问题进行定向修复与验证（严禁敷衍或跳过实测）：`,
        `\n【上一轮验收反馈】\n${reviewText}`,
      ].join('\n');
    };

    let currentReq = requirementText;
    let currentHistory = history;
    let currentDoc = doc;
    let currentRefs = refs;
    let currentIsRework = isRework;

    try {
      while (true) {
        if (controller.signal.aborted) throw new Error('任务已取消');
        const autoCfg = thread.autoAdvance ?? resolveAutoAdvance(thread.mode);
        this.traffic.assertBudget(thread.id, autoCfg.tokenBudget);

        const r = thread.round;
        const parentContext = !currentIsRework
          ? await this.prepareInheritedParentContext(thread, controller, statusText => {
              setStage('codex_plan', { liveText: statusText });
            })
          : '';

        let brainContext = '';
        try {
          const recalled = this.brain ? await this.brain.recall({
            query: `${thread.title}\n${currentReq.slice(0, 400)}`,
            projectId: thread.projectName,
            domainId: 'code',
            graphHops: 1,
            tokenBudget: 1200,
          }) : null;
          brainContext = recalled?.contextText ?? '';
        } catch { /* non-blocking brain recall */ }

        const tunerGuidance = this.tuner.formatGuidanceForPrompt('code');
        const reqMd = [
          `# 第 ${r} 轮任务输入 (${new Date().toISOString()})`,
          `- 项目目录: \`${thread.cwd}\``,
          `- 流水线模式: ${thread.mode === 'major' ? '重大（双验收）' : '标准（Codex读与计划 → DeepSeek开发 → Antigravity验收）'}`,
          '',
          tunerGuidance ? `${tunerGuidance}\n` : '',
          brainContext ? `## 知识大脑召回（共同记忆 + 领域知识 + 项目上下文）\n${brainContext}\n` : '',
          parentContext ? `## 母对话总结与继承上下文\n${parentContext}\n` : '',
          '## 需求正文',
          currentReq,
          currentRefs?.length ? `\n## 引用资料\n${currentRefs.map(item => `### ${item.title}\n${item.summary}`).join('\n\n')}` : '',
          StudioService.docPromptBlock(currentDoc, '附件'),
        ].filter(Boolean).join('\n');
        this.saveArtifact(thread, `01-requirement-r${r}.md`, `第 ${r} 轮需求原文`, reqMd);

        let planText = '';
        if (!currentIsRework) {
          setStage('codex_plan', { status: 'running', startedAt: Date.now(), liveText: 'Codex 正在只读扫描仓库并制定计划…', liveLogs: ['Codex 正在只读扫描仓库并制定计划…'], toolEvents: [] });
          const codexToolEvents: NonNullable<ThreadMessage['toolEvents']> = [];
          const resumeContext = buildThreadResumeContext(thread, r, name => this.readArtifact(thread.id, name).content);
          const planPrompt = [
            `你现在担任本工作区的【阶段 1/3：读取任务与规划架构师（只读模式）】。工作区目录：${thread.cwd}。`,
            '禁止改动任何代码文件！请直接阅读仓库现状与用户需求，产出清晰、可执行的技术交办计划，严格包含以下三节（中文）：',
            '## 1. 读取任务与现状（准确指出涉及模块、现状问题与真实约束）',
            '## 2. 实施计划与修改清单（列出具体要修改/新增的文件与关键逻辑）',
            '## 3. 验收标准与验证命令（给后续开发与 Antigravity 验收核对）',
            '',
            resumeContext,
            reqMd,
          ].filter(Boolean).join('\n');

          planText = await this.runners.runCodex({
            cwd: thread.cwd,
            prompt: planPrompt,
            role: 'plan',
            threadId: thread.id,
            projectId: thread.projectId,
            domainId: 'code',
            signal: controller.signal,
            onProgress: line => {
              pushStageLive('codex_plan', line);
            },
            onEvent: ev => {
              pushStageLive('codex_plan', ev.text, codexToolEvents, ev);
            },
          });

          const planFile = `02-codex-plan-r${r}.md`;
          this.saveArtifact(thread, planFile, `Codex 读取与计划 (R${r})`, planText, 'codex_plan');
          setStage('codex_plan', {
            status: 'completed',
            finishedAt: Date.now(),
            summary: planText.slice(0, 220).replace(/\s+/gu, ' '),
            artifactName: planFile,
            liveText: undefined,
            liveLogs: undefined,
            toolEvents: undefined,
          });
          thread.messages.push({
            id: randomUUID(),
            role: 'assistant',
            kind: 'stage_result',
            actor: 'Codex',
            title: '阶段 1/3 · Codex 已完成任务读取与实施计划',
            text: planText,
            artifactName: planFile,
            ...(codexToolEvents.length > 0 ? { toolEvents: codexToolEvents.slice(0, 40) } : {}),
            createdAt: Date.now(),
          });
          this.emitThread(thread);
        } else {
          const prevPlan = thread.artifacts.findLast(a => a.stageId === 'codex_plan');
          if (prevPlan) {
            planText = this.readArtifact(thread.id, prevPlan.name).content;
          }
        }

        if (controller.signal.aborted) throw new Error('任务已取消');
        this.traffic.assertBudget(thread.id, autoCfg.tokenBudget);

        let devText = '';
        let diffAfterDev: WorkspaceDiff;

        // 开发阶段由谁执行：以建线程时生成的阶段表为准（trae_dev / deepseek_dev），
        // 避免运行中改配置后产物归属与阶段对不上。
        const devStageId = devStageIdOf(thread.stages);
        const devActor = devStageId === 'trae_dev' ? 'Trae' : 'DeepSeek';
        const useTraeDev = devStageId === 'trae_dev' && Boolean(this.runners.runTrae);

        // 仅重跑验收：代码已开发完成，不得再次调用开发 agent 改动工作区。
        if (reviewOnly) {
          setStage(devStageId, {
            status: 'skipped',
            summary: '沿用上一轮已完成的开发结果，仅重跑独立验收',
          });
          const prevDev = thread.artifacts.findLast(a => a.stageId === devStageId);
          if (prevDev) {
            try {
              devText = this.readArtifact(thread.id, prevDev.name).content;
            } catch { /* 产物缺失不阻塞验收 */ }
          }
          diffAfterDev = await collectWorkspaceDiff(thread.cwd, controller.signal, { baseline: thread.gitBaseline ?? null });
          this.monitor.emit('diff', diffAfterDev);
        } else {
        setStage(devStageId, { status: 'running', startedAt: Date.now(), liveText: useTraeDev ? '正在启动 Trae Agent 开发实现…' : '正在启动 DeepSeek 开发实现…' });
        const liveToolEvents: NonNullable<ThreadMessage['toolEvents']> = [];
        const devPrompt = [
          `你现在担任【阶段 2/3：${devActor} 工程实现者】。工作区目录：${thread.cwd}。`,
          currentIsRework
            ? '这是一次根据独立验收意见发起的【返工修复】。请针对问题逐项修复并重新运行测试，只报告真实执行过的命令结果。'
            : '请严格按照 Codex 制定的实施计划落盘修改代码，并在修改完成后运行相关的构建与测试验证，最后汇总改了哪些文件以及验证结果。',
          '',
          currentIsRework ? currentReq : `【用户需求】\n${currentReq}`,
          planText ? `\n【Codex 实施计划】\n${planText}` : '',
        ].filter(Boolean).join('\n');

        const onDeepSeekEvent = (ev: Parameters<NonNullable<Parameters<PipelineRunners['runDeepSeek']>[0]['onEvent']>>[0]) => {
          if (ev.kind === 'tool_start' || ev.kind === 'tool_done') {
            pushStageLive(devStageId, ev.text, liveToolEvents, ev);
          } else if (ev.kind === 'delta' && ev.text.trim()) {
            const st = thread.stages.find(s => s.id === devStageId);
            if (st) {
              st.liveText = ev.text.trim().slice(-200);
              this.monitor.emit('thread', thread);
            }
          } else if (ev.kind === 'status') {
            pushStageLive(devStageId, ev.text);
          }
        };

        let devOut: Awaited<ReturnType<PipelineRunners['runDeepSeek']>> | null = null;
        let devFile = '';
        // 声明在分支之外：收尾判定要在两个开发分支之后统一读取。
        let devContinuations = 0;

        if (useTraeDev) {
          // Trae Agent 承担开发：它自己是完整 agent（读写文件 + 跑命令），
          // 没有 DeepSeek runner 那套「工具步数续接」概念，一次调用即为整轮。
          setStage(devStageId, { liveText: 'Trae Agent 正在按计划落盘实现并验证…' });
          const traeDevEvents: NonNullable<ThreadMessage['toolEvents']> = [];
          try {
            devText = await this.runners.runTrae!({
              cwd: thread.cwd,
              prompt: devPrompt,
              role: 'dev',
              threadId: thread.id,
              projectId: thread.projectId,
              domainId: 'code',
              signal: controller.signal,
              onProgress: line => {
                pushStageLive(devStageId, line);
              },
              onEvent: ev => {
                pushStageLive(devStageId, ev.text, traeDevEvents, ev);
              },
            });
          } catch (err) {
            if (controller.signal.aborted || err instanceof TrafficBudgetError) throw err;
            const detail = err instanceof Error ? err.message : String(err);
            const reason = `Trae Agent 未能完成本轮开发，未产出可验收的代码：${detail}`.slice(0, 1800);
            setStage(devStageId, {
              status: 'failed',
              finishedAt: Date.now(),
              summary: '开发 agent 异常退出，本轮未产出代码',
              liveText: undefined,
            });
            thread.status = 'waiting_human';
            thread.interruptKind = 'dev_tool_failure';
            thread.currentStage = devStageId;
            thread.pauseReason = reason;
            thread.lastError = reason;
            thread.messages.push({
              id: randomUUID(),
              role: 'system',
              kind: 'error',
              actor: 'Jws',
              title: 'Trae 开发异常 · 等待人工介入',
              text: reason,
              createdAt: Date.now(),
            });
            this.emitThread(thread);
            return;
          }
          devText = devText.trim() || 'Trae Agent 已完成本轮开发执行。';
          devFile = `03-trae-dev-r${r}.md`;
          liveToolEvents.push(...traeDevEvents);
        } else {
        devOut = await this.runDeepSeek({
          cwd: thread.cwd,
          prompt: devPrompt,
          history: currentHistory,
          model: thread.model,
          threadId: thread.id,
          projectId: thread.projectId,
          domainId: 'code',
          images: StudioService.imagesOf(currentDoc),
          signal: controller.signal,
          onEvent: onDeepSeekEvent,
        });
        const devParts: string[] = [devOut.finalResponse.trim() || 'DeepSeek 已完成本轮开发执行。'];

        while (devOut.truncated && devOut.stopReason !== 'step_limit' && devContinuations < 2) {
          if (controller.signal.aborted) throw new Error('任务已取消');
          this.traffic.assertBudget(thread.id, autoCfg.tokenBudget);
          devContinuations += 1;
          setStage(devStageId, {
            liveText: `DeepSeek 工具步数已满，正在自动续接第 ${devContinuations} 次收尾…`,
          });
          const continuePrompt = [
            `上一轮开发达到单轮工具步数上限，请紧接着完成尚未收尾的修改、运行构建/测试验证并给出完整汇总。`,
            `\n【上一轮阶段进展】\n${devOut.finalResponse.trim()}`,
            planText ? `\n【Codex 实施计划】\n${planText}` : '',
          ].filter(Boolean).join('\n');
          devOut = await this.runDeepSeek({
            cwd: thread.cwd,
            prompt: continuePrompt,
            history: currentHistory,
            model: thread.model,
            threadId: thread.id,
            projectId: thread.projectId,
            domainId: 'code',
            signal: controller.signal,
            onEvent: onDeepSeekEvent,
          });
          if (devOut.finalResponse.trim()) {
            devParts.push(`### 自动续接 ${devContinuations}\n${devOut.finalResponse.trim()}`);
          }
        }

        devText = devParts.join('\n\n');
        devFile = `03-deepseek-dev-r${r}.md`;
        }

        this.saveArtifact(thread, devFile, `${devActor} 开发交付 (R${r})`, devText, devStageId);

        diffAfterDev = await collectWorkspaceDiff(thread.cwd, controller.signal, { baseline: thread.gitBaseline ?? null });
        this.monitor.emit('diff', diffAfterDev);
        // 记录本轮实际改动路径，作为后续交付白名单。
        // 注意：diff 默认分页（limit=60），必须用全量路径枚举，否则 >60 文件时白名单会被截断。
        const allChanged = await listChangedPaths(thread.cwd, controller.signal).catch(() => [] as string[]);
        const preexisting = new Set((thread.gitBaseline?.dirtyPaths ?? []).map(p => p.replace(/\\/gu, '/')));
        const eligiblePaths = allChanged.filter(p => !preexisting.has(p) || Boolean(thread.workItem?.inputHashes?.[p]));
        const reviewedHashes = hashPaths(thread.cwd, eligiblePaths);
        thread.reviewedPaths = eligiblePaths.filter(p => !preexisting.has(p) || reviewedHashes[p] !== thread.workItem?.inputHashes?.[p]);
        // 对已核对的上游续改另记版本；保持 Git 提交阶段原有的任务前改动保护。
        thread.reviewedHashes = Object.fromEntries(thread.reviewedPaths.map(path => [path, reviewedHashes[path]!]));

        // 续接耗尽后仍处于截断状态：本轮开发并未真正收尾，不得标记完成，也不得进入验收。
        // Trae 分支没有续接概念，devOut 恒为 null，此判定天然不成立。
        if (devOut?.truncated) {
          const usedContinuations = devContinuations + (devOut.continuationsUsed ?? 0);
          const reason = `${devActor} 连续 ${usedContinuations} 次自动续接后仍未完成本轮开发（执行轮次或模型输出被截断），已暂停等待人工介入`;
          setStage(devStageId, {
            status: 'failed',
            finishedAt: Date.now(),
            summary: `续接 ${usedContinuations} 次后仍被截断，未完成`,
            artifactName: devFile,
            liveText: undefined,
          });
          thread.status = 'waiting_human';
          thread.interruptKind = 'dev_truncated';
          thread.currentStage = devStageId;
          thread.pauseReason = reason;
          thread.lastError = reason;
          thread.messages.push({
            id: randomUUID(),
            role: 'system',
            kind: 'error',
            actor: 'Jws',
            title: '开发阶段未收尾 · 等待人工介入',
            text: reason,
            artifactName: devFile,
            createdAt: Date.now(),
          });
          this.emitThread(thread);
          return;
        }

        setStage(devStageId, {
          status: 'completed',
          finishedAt: Date.now(),
          summary: `工作区共 ${diffAfterDev.totalFiles} 个变更文件，本轮可归属 ${thread.reviewedPaths.length} 个 (+${diffAfterDev.totalAdditions} -${diffAfterDev.totalDeletions})`,
          artifactName: devFile,
          liveText: undefined,
        });
        thread.messages.push({
          id: randomUUID(),
          role: 'assistant',
          kind: 'stage_result',
          actor: 'DeepSeek',
          title: `阶段 2/3 · DeepSeek 开发完成（工作区共 ${diffAfterDev.totalFiles} 个变更文件，本轮可归属 ${thread.reviewedPaths.length} 个）`,
          text: devText,
          artifactName: devFile,
          toolEvents: liveToolEvents.slice(0, 40),
          createdAt: Date.now(),
        });
        this.emitThread(thread);
        }

        if (controller.signal.aborted) throw new Error('任务已取消');
        this.traffic.assertBudget(thread.id, autoCfg.tokenBudget);

        setStage('antigravity_review', { status: 'running', startedAt: Date.now(), liveText: 'Antigravity 正在基于实时代码快照独立验收…' });
        const diffSummary = formatDiffForPrompt(diffAfterDev);
        const reviewPrompt = [
          `你现在担任【独立验收官（Antigravity）】。工作区目录：${thread.cwd}。`,
          '请以最严格的高级工程师视角审查刚刚完成的修改（必要时可直接运行只读检查命令/查看仓库文件确认），核对是否完整满足需求、计划与质量标准。',
          '重要：请在回复的最后一行明确写上固定判定标记之一：`DECISION: PASS` 或 `DECISION: REWORK`。若给出 REWORK，请逐条列出必须修复的具体问题。',
          '',
          `【本轮输入】\n${currentReq}`,
          planText ? `\n【Codex 计划】\n${planText}` : '',
          `\n【DeepSeek 开发说明】\n${devText}`,
          `\n【当前代码 Diff 快照】\n${diffSummary}`,
        ].filter(Boolean).join('\n');

        let agyOut = '';
        let agyToolFailure: string | null = null;
        const agyToolEvents: NonNullable<ThreadMessage['toolEvents']> = [];
        for (let attempt = 1; attempt <= 2; attempt++) {
          try {
            agyOut = await this.runners.runAntigravity({
              cwd: thread.cwd,
              prompt: reviewPrompt,
              role: 'review',
              threadId: thread.id,
              projectId: thread.projectId,
              domainId: 'code',
              signal: controller.signal,
              onProgress: text => {
                pushStageLive('antigravity_review', text);
              },
              onEvent: ev => {
                pushStageLive('antigravity_review', ev.text, agyToolEvents, ev);
              },
            });
            agyToolFailure = null;
            break;
          } catch (err) {
            if (controller.signal.aborted || err instanceof TrafficBudgetError) {
              throw err;
            }
            agyToolFailure = err instanceof Error ? err.message : 'Antigravity 未返回结果';
            if (attempt >= 2) break;
            setStage('antigravity_review', {
              liveText: `Antigravity 验收异常（${agyToolFailure}），正在自动重试…`,
            });
          }
        }

        // 验收工具故障：不是评审意见，不能当作返工要求喂给 DeepSeek，直接挂起等待人工。
        if (agyToolFailure) {
          const reason = `Antigravity 验收工具连续 2 次异常，未取得有效评审结果：${agyToolFailure}`;
          setStage('antigravity_review', {
            status: 'failed',
            finishedAt: Date.now(),
            summary: '验收工具故障，未取得评审结论',
            liveText: undefined,
            liveLogs: undefined,
            toolEvents: undefined,
          });
          thread.status = 'waiting_human';
          thread.interruptKind = 'review_tool_failure';
          thread.currentStage = 'antigravity_review';
          thread.pauseReason = reason;
          thread.lastError = reason;
          thread.messages.push({
            id: randomUUID(),
            role: 'system',
            kind: 'error',
            actor: 'Jws',
            title: '验收工具故障 · 等待人工介入',
            text: reason,
            createdAt: Date.now(),
          });
          this.emitThread(thread);
          return;
        }

        const agyDecision = parseReviewDecision(agyOut);
        const agyFile = `04-antigravity-review-r${r}.md`;
        this.saveArtifact(thread, agyFile, `Antigravity 验收报告 (R${r})`, agyOut, 'antigravity_review');

        // 无明确结论：既不能通过，也不能当作返工意见，挂起等待人工判定。
        if (agyDecision === 'UNKNOWN') {
          const reason = 'Antigravity 未在最后一行给出明确的 DECISION: PASS / DECISION: REWORK 判定，无法确认验收结论';
          setStage('antigravity_review', {
            status: 'failed',
            finishedAt: Date.now(),
            decision: 'UNKNOWN',
            summary: '验收结论不明确（缺少末行判定标记）',
            artifactName: agyFile,
            liveText: undefined,
            liveLogs: undefined,
            toolEvents: undefined,
          });
          thread.status = 'waiting_human';
          thread.interruptKind = 'review_unknown';
          thread.currentStage = 'antigravity_review';
          thread.pauseReason = reason;
          thread.lastError = reason;
          thread.messages.push({
            id: randomUUID(),
            role: 'assistant',
            kind: 'stage_result',
            actor: 'Antigravity',
            title: '阶段 3/3 · Antigravity 验收结论不明确',
            text: agyOut,
            decision: 'UNKNOWN',
            artifactName: agyFile,
            createdAt: Date.now(),
          });
          this.emitThread(thread);
          return;
        }

        setStage('antigravity_review', {
          status: agyDecision === 'PASS' ? 'completed' : 'failed',
          finishedAt: Date.now(),
          decision: agyDecision,
          summary: agyDecision === 'PASS' ? 'Antigravity 独立验收通过' : 'Antigravity 要求返工修改',
          artifactName: agyFile,
          liveText: undefined,
          liveLogs: undefined,
          toolEvents: undefined,
        });
        thread.messages.push({
          id: randomUUID(),
          role: 'assistant',
          kind: 'stage_result',
          actor: 'Antigravity',
          title: `阶段 3/3 · Antigravity 验收结果：${agyDecision === 'PASS' ? '通过' : '需要返工'}`,
          text: agyOut,
          decision: agyDecision,
          artifactName: agyFile,
          ...(agyToolEvents.length > 0 ? { toolEvents: agyToolEvents.slice(0, 40) } : {}),
          createdAt: Date.now(),
        });

        if (agyDecision !== 'PASS') {
          void this.brain?.remember({
            scopeType: 'project',
            scopeId: thread.projectName,
            kind: 'lesson',
            title: `${thread.title} · R${r} 验收返工教训`,
            content: agyOut.slice(0, 1200),
            tags: ['rework', 'antigravity'],
            sourceRefs: [{ sourceType: 'studio', path: thread.cwd, recordId: thread.id, at: Date.now() }],
          }).catch(() => {});
          const nextPrompt = prepareNextAutoRound('Antigravity', agyOut);
          if (!nextPrompt) return;
          currentReq = nextPrompt;
          currentHistory = buildConversationHistory(thread.messages);
          currentDoc = undefined;
          currentRefs = undefined;
          currentIsRework = true;
          continue;
        }

        // 第四道独立验收（Trae Agent CLI）：只在配置开启时执行，Antigravity 已通过后再复核一次。
        if (this.config.traeReview) {
          const runTrae = this.runners.runTrae;
          if (!runTrae) {
            setStage('trae_review', {
              status: 'skipped',
              finishedAt: Date.now(),
              summary: '当前 runner 未实现 Trae Agent，已跳过该阶段',
              liveText: undefined,
              liveLogs: undefined,
              toolEvents: undefined,
            });
          } else {
            this.traffic.assertBudget(thread.id, autoCfg.tokenBudget);
            setStage('trae_review', {
              status: 'running',
              startedAt: Date.now(),
              liveText: 'Trae Agent 正在进行第四道独立复核…',
              liveLogs: ['Trae Agent 正在进行第四道独立复核…'],
              toolEvents: [],
            });
            const traeToolEvents: NonNullable<ThreadMessage['toolEvents']> = [];
            let traeOut = '';
            let traeFailure: string | null = null;
            const traePrompt = `${reviewPrompt}\n\n（说明：以上为 Antigravity 初验通过后的第四道独立复核，请你以自己的工具独立核对代码与需求，从不同视角查找遗漏问题。）`;
            for (let attempt = 1; attempt <= 2; attempt += 1) {
              try {
                traeOut = await runTrae.call(this.runners, {
                  cwd: thread.cwd,
                  prompt: traePrompt,
                  role: 'review',
                  threadId: thread.id,
                  projectId: thread.projectId,
                  domainId: 'code',
                  signal: controller.signal,
                  onProgress: line => {
                    pushStageLive('trae_review', line);
                  },
                  onEvent: ev => {
                    pushStageLive('trae_review', ev.text, traeToolEvents, ev);
                  },
                });
                traeFailure = null;
                break;
              } catch (err) {
                if (controller.signal.aborted || err instanceof TrafficBudgetError) throw err;
                traeFailure = err instanceof Error ? err.message : String(err);
                if (attempt < 2) {
                  setStage('trae_review', { liveText: `Trae 复核异常，正在重试（第 ${attempt + 1} 次）…` });
                }
              }
            }

            if (traeFailure) {
              const reason = `Trae Agent 复核连续 2 次异常，未取得有效结论：${traeFailure}`;
              setStage('trae_review', {
                status: 'failed',
                finishedAt: Date.now(),
                summary: '复核工具故障，未取得复核结论',
                liveText: undefined,
                liveLogs: undefined,
                toolEvents: undefined,
              });
              thread.status = 'waiting_human';
              thread.interruptKind = 'review_tool_failure';
              thread.currentStage = 'trae_review';
              thread.pauseReason = reason;
              thread.lastError = reason;
              thread.messages.push({
                id: randomUUID(),
                role: 'system',
                kind: 'error',
                actor: 'Jws',
                title: 'Trae 复核工具故障 · 等待人工介入',
                text: reason,
                createdAt: Date.now(),
              });
              this.emitThread(thread);
              return;
            }

            const traeDecision = parseReviewDecision(traeOut);
            const traeFile = `05-trae-review-r${r}.md`;
            this.saveArtifact(thread, traeFile, `Trae Agent 复核报告 (R${r})`, traeOut, 'trae_review');

            if (traeDecision === 'UNKNOWN') {
              const reason = 'Trae Agent 未在最后一行给出明确的 DECISION: PASS / DECISION: REWORK 判定，无法确认复核结论';
              setStage('trae_review', {
                status: 'failed',
                finishedAt: Date.now(),
                decision: 'UNKNOWN',
                summary: '复核结论不明确（缺少末行判定标记）',
                artifactName: traeFile,
                liveText: undefined,
                liveLogs: undefined,
                toolEvents: undefined,
              });
              thread.status = 'waiting_human';
              thread.interruptKind = 'review_unknown';
              thread.currentStage = 'trae_review';
              thread.pauseReason = reason;
              thread.lastError = reason;
              thread.messages.push({
                id: randomUUID(),
                role: 'assistant',
                kind: 'stage_result',
                actor: 'Trae',
                title: 'Trae 复核结论不明确 · 等待人工判定',
                text: traeOut,
                decision: 'UNKNOWN',
                artifactName: traeFile,
                createdAt: Date.now(),
              });
              this.emitThread(thread);
              return;
            }

            setStage('trae_review', {
              status: traeDecision === 'PASS' ? 'completed' : 'failed',
              finishedAt: Date.now(),
              decision: traeDecision,
              summary: traeDecision === 'PASS' ? 'Trae Agent 独立复核通过' : 'Trae Agent 要求返工修改',
              artifactName: traeFile,
              liveText: undefined,
              liveLogs: undefined,
              toolEvents: undefined,
            });
            thread.messages.push({
              id: randomUUID(),
              role: 'assistant',
              kind: 'stage_result',
              actor: 'Trae',
              title: `Trae Agent 复核结果：${traeDecision === 'PASS' ? '通过' : '需要返工'}`,
              text: traeOut,
              decision: traeDecision,
              artifactName: traeFile,
              ...(traeToolEvents.length > 0 ? { toolEvents: traeToolEvents.slice(0, 40) } : {}),
              createdAt: Date.now(),
            });

            if (traeDecision !== 'PASS') {
              void this.brain?.remember({
                scopeType: 'project',
                scopeId: thread.projectName,
                kind: 'lesson',
                title: `${thread.title} · R${r} Trae 复核返工教训`,
                content: traeOut.slice(0, 1200),
                tags: ['rework', 'trae'],
                sourceRefs: [{ sourceType: 'studio', path: thread.cwd, recordId: thread.id, at: Date.now() }],
              }).catch(() => {});
              const nextPrompt = prepareNextAutoRound('Trae', traeOut);
              if (!nextPrompt) return;
              currentReq = nextPrompt;
              currentHistory = buildConversationHistory(thread.messages);
              currentDoc = undefined;
              currentRefs = undefined;
              currentIsRework = true;
              continue;
            }
          }
        }

        if (thread.mode === 'major') {
          this.traffic.assertBudget(thread.id, autoCfg.tokenBudget);
          setStage('codex_review', { status: 'running', startedAt: Date.now(), liveText: '重大任务模式：Codex 正在进行第二道独立复核…', liveLogs: ['Codex 正在进行第二道独立复核…'], toolEvents: [] });
          const codexReviewTools: NonNullable<ThreadMessage['toolEvents']> = [];
          let codexReviewOut = '';
          let codexToolFailure: string | null = null;
          for (let attempt = 1; attempt <= 2; attempt += 1) {
            try {
              codexReviewOut = await this.runners.runCodex({
                cwd: thread.cwd,
                prompt: `${reviewPrompt}\n\n（说明：以上为重大任务的第二道独立复核；Antigravity 已初验通过，请从不同视角核查是否存在遗漏问题。）`,
                role: 'review',
                threadId: thread.id,
                projectId: thread.projectId,
                domainId: 'code',
                signal: controller.signal,
                onProgress: line => {
                  pushStageLive('codex_review', line);
                },
                onEvent: ev => {
                  pushStageLive('codex_review', ev.text, codexReviewTools, ev);
                },
              });
              codexToolFailure = null;
              break;
            } catch (err) {
              if (controller.signal.aborted) throw err;
              codexToolFailure = err instanceof Error ? err.message : String(err);
              if (attempt < 2) {
                setStage('codex_review', { liveText: `Codex 复核工具异常，正在重试（第 ${attempt + 1} 次）…` });
              }
            }
          }
          // 复核工具连续故障：未取得有效结论，挂起等待人工，不能当作返工意见。
          if (codexToolFailure) {
            const reason = `Codex 复核工具连续 2 次异常，未取得有效复核结果：${codexToolFailure}`;
            setStage('codex_review', {
              status: 'failed',
              finishedAt: Date.now(),
              summary: '复核工具故障，未取得复核结论',
              liveText: undefined,
              liveLogs: undefined,
              toolEvents: undefined,
            });
            thread.status = 'waiting_human';
            thread.interruptKind = 'review_tool_failure';
            thread.currentStage = 'codex_review';
            thread.pauseReason = reason;
            thread.lastError = reason;
            thread.messages.push({
              id: randomUUID(),
              role: 'system',
              kind: 'error',
              actor: 'Jws',
              title: 'Codex 复核工具故障 · 等待人工介入',
              text: reason,
              createdAt: Date.now(),
            });
            this.emitThread(thread);
            return;
          }
          const codexDecision = parseReviewDecision(codexReviewOut);
          // 复核结论不明确：既不能通过，也不能当作返工意见，挂起等待人工判定。
          if (codexDecision === 'UNKNOWN') {
            const reason = 'Codex 未在最后一行给出明确的 DECISION: PASS / DECISION: REWORK 判定，无法确认复核结论';
            const codexUnknownFile = `05-codex-review-r${r}.md`;
            this.saveArtifact(thread, codexUnknownFile, `Codex 双重复核报告 (R${r})`, codexReviewOut, 'codex_review');
            setStage('codex_review', {
              status: 'failed',
              finishedAt: Date.now(),
              decision: 'UNKNOWN',
              summary: '复核结论不明确（缺少末行判定标记）',
              artifactName: codexUnknownFile,
              liveText: undefined,
              liveLogs: undefined,
              toolEvents: undefined,
            });
            thread.status = 'waiting_human';
            thread.interruptKind = 'review_unknown';
            thread.currentStage = 'codex_review';
            thread.pauseReason = reason;
            thread.lastError = reason;
            thread.messages.push({
              id: randomUUID(),
              role: 'assistant',
              kind: 'stage_result',
              actor: 'Codex',
              title: '阶段 4/4 · Codex 复核结论不明确',
              text: codexReviewOut,
              decision: 'UNKNOWN',
              artifactName: codexUnknownFile,
              createdAt: Date.now(),
            });
            this.emitThread(thread);
            return;
          }
          const codexReviewFile = `05-codex-review-r${r}.md`;
          this.saveArtifact(thread, codexReviewFile, `Codex 双重复核报告 (R${r})`, codexReviewOut, 'codex_review');
          setStage('codex_review', {
            status: codexDecision === 'PASS' ? 'completed' : 'failed',
            finishedAt: Date.now(),
            decision: codexDecision,
            summary: codexDecision === 'PASS' ? 'Codex 双重复核通过' : 'Codex 复核要求返工',
            artifactName: codexReviewFile,
            liveText: undefined,
            liveLogs: undefined,
            toolEvents: undefined,
          });
          thread.messages.push({
            id: randomUUID(),
            role: 'assistant',
            kind: 'stage_result',
            actor: 'Codex',
            title: `阶段 4/4 · Codex 独立复核：${codexDecision === 'PASS' ? '通过' : '需要返工'}`,
            text: codexReviewOut,
            decision: codexDecision,
            artifactName: codexReviewFile,
            ...(codexReviewTools.length > 0 ? { toolEvents: codexReviewTools.slice(0, 40) } : {}),
            createdAt: Date.now(),
          });

          if (codexDecision !== 'PASS') {
            const nextPrompt = prepareNextAutoRound('Codex', codexReviewOut);
            if (!nextPrompt) return;
            currentReq = nextPrompt;
            currentHistory = buildConversationHistory(thread.messages);
            currentDoc = undefined;
            currentRefs = undefined;
            currentIsRework = true;
            continue;
          }
        }

        thread.reviewDecision = 'PASS';
        thread.pauseReason = null;
        thread.stagnantRounds = 0;
        thread.lastReviewFingerprint = null;
        thread.status = 'completed';
        void this.tuner.recordOutcome({
          domainId: 'code',
          projectId: thread.projectName,
          passedOnFirstRound: thread.round === 1,
          finalPassed: true,
          rounds: thread.round,
          userCorrected: false,
        }).catch(() => {});
        this.emitThread(thread);
        return;
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : '流水线执行失败';
      const aborted = controller.signal.aborted;
      const isBudget = error instanceof TrafficBudgetError;
      thread.status = aborted ? 'cancelled' : isBudget ? 'waiting_human' : 'failed';
      thread.interruptKind = aborted ? 'cancelled' : isBudget ? 'budget' : 'error';
      thread.currentStage = thread.stages.find(s => s.status === 'running')?.id ?? thread.currentStage ?? null;
      thread.lastError = isBudget ? null : msg;
      thread.pauseReason = isBudget ? msg : null;
      for (const st of thread.stages) {
        if (st.status === 'running') {
          st.status = isBudget ? 'pending' : 'failed';
          st.finishedAt = Date.now();
          st.liveText = undefined;
        }
      }
      thread.messages.push({
        id: randomUUID(),
        role: 'system',
        kind: isBudget ? 'text' : 'error',
        actor: 'Jws',
        title: aborted ? '已中止流水线' : isBudget ? '流量预算熔断 · 等待人工确认' : '流水线执行中断',
        text: msg,
        createdAt: Date.now(),
      });
      this.emitThread(thread);
    } finally {
      this.activeControllers.delete(thread.id);
    }
  }
}
