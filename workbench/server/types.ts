import type { AgentPlan, AgentQuestion } from '../shared/plugins.ts';

export type ThreadMode = 'pipeline' | 'major' | 'chat' | 'autopilot';

export type ThreadStatus =
  | 'idle'
  | 'running'
  | 'needs_rework'
  | 'waiting_human'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface AutoAdvanceConfig {
  enabled: boolean;
  maxAutoRounds: number;
  maxStagnantRounds: number;
  tokenBudget?: number;
}

export type StageId =
  | 'codex_plan'
  | 'deepseek_dev'
  | 'trae_dev'
  | 'antigravity_review'
  | 'trae_review'
  | 'codex_review'
  | 'autopilot_decompose'
  | `autopilot_step_${number}`;

export type StageStatus =
  | 'pending'
  | 'running'
  | 'completed'
  | 'failed'
  | 'skipped';

export type ReviewDecision = 'PASS' | 'REWORK' | 'UNKNOWN';

export interface AttachedDocument {
  name: string;
  content: string;
  characters: number;
  /** text = 已解析出纯文本；image = 保留原始 base64 供多模态模型直接读取。 */
  kind?: 'text' | 'image';
  mime?: string;
  base64?: string;
  bytes?: number;
}

export interface ReferencedHubItem {
  id: string;
  title: string;
  summary: string;
  app?: string | null;
  source?: string | null;
}

export interface StageRecord {
  id: StageId;
  actor: 'Codex' | 'DeepSeek' | 'Antigravity' | 'Trae';
  title: string;
  status: StageStatus;
  startedAt: number | null;
  finishedAt: number | null;
  summary: string;
  artifactName: string | null;
  decision?: ReviewDecision;
  liveText?: string;
  liveLogs?: string[];
  toolEvents?: { name: string; status: 'running' | 'done' | 'error'; detail: string; path?: string; action?: 'write' | 'edit' | 'cmd' }[];
  childThreadId?: string;
}

export interface ThreadMessage {
  id: string;
  role: 'user' | 'assistant' | 'system';
  kind: 'text' | 'stage_result' | 'error' | 'question';
  title?: string;
  actor?: 'Codex' | 'DeepSeek' | 'Antigravity' | 'Trae' | 'Jws';
  text: string;
  createdAt: number;
  documentName?: string;
  references?: ReferencedHubItem[];
  artifactName?: string;
  decision?: ReviewDecision;
  toolEvents?: { name: string; status: 'running' | 'done' | 'error'; detail: string; path?: string; action?: 'write' | 'edit' | 'cmd' }[];
}

export interface ArtifactMeta {
  name: string;
  title: string;
  stageId?: StageId;
  createdAt: number;
  size: number;
}

export interface StudioProject {
  id: string;
  name: string;
  cwd: string;
  description: string;
  pinned: boolean;
  previewUrl: string | null;
  demoEntry: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface ThreadContextSummary {
  text: string;
  messageCount: number;
  updatedAt: number;
}

export interface PipelineThread {
  id: string;
  question?: AgentQuestion;
  agentPlan?: AgentPlan;
  autopilotPlan?: { requirementText: string; overview: string; tasks: Array<{ title: string; goal: string }> };
  workItem?: { id: string; requirementVersion: number; generation: number; inputHashes?: Record<string, string> };
  projectId?: string;
  parentId?: string | null;
  title: string;
  cwd: string;
  projectName: string;
  mode: ThreadMode;
  status: ThreadStatus;
  pinned: boolean;
  provider: string;
  model: string;
  previewUrl?: string | null;
  createdAt: number;
  updatedAt: number;
  lastError: string | null;
  reviewDecision: ReviewDecision | null;
  round: number;
  stages: StageRecord[];
  messages: ThreadMessage[];
  artifacts: ArtifactMeta[];
  contextSummary?: ThreadContextSummary | null;
  autoAdvance?: AutoAdvanceConfig;
  pauseReason?: string | null;
  stagnantRounds?: number;
  lastReviewFingerprint?: string | null;
  /** 任务开始时的 Git 基线；历史线程缺失时视为“无法确认改动归属”。 */
  gitBaseline?: GitBaseline | null;
  /** 本轮任务期间被审阅过的改动路径，作为交付白名单。 */
  reviewedPaths?: string[];
  /** 审阅时的文件内容指纹（路径 → 哈希），用于阻止验收后内容被二次修改仍被提交。 */
  reviewedHashes?: Record<string, string>;
  /** 当前执行到的阶段，用于中断后从实际阶段继续。 */
  currentStage?: StageId | null;
  /** 中断/挂起时记录的原因分类，决定恢复策略。 */
  interruptKind?: InterruptKind | null;
  /** 上一轮快照：sendMessage 重置状态前保存，供规划阶段续接使用。 */
  lastRoundSnapshot?: RoundSnapshot | null;
}

export type InterruptKind =
  | 'dev_truncated'
  | 'dev_tool_failure'
  | 'review_tool_failure'
  | 'review_unknown'
  | 'budget'
  | 'cancelled'
  | 'error';

/** 上一轮执行快照，避免 sendMessage 重置状态后丢失续接上下文。 */
export interface RoundSnapshot {
  round: number;
  status: ThreadStatus;
  lastError: string | null;
  pauseReason: string | null;
  interruptKind: InterruptKind | null;
  currentStage: StageId | null;
  stages: Array<{ id: StageId; actor: string; title: string; status: StageStatus; decision?: ReviewDecision; summary: string }>;
  planArtifact: string | null;
  devArtifact: string | null;
  reviewArtifact: string | null;
  capturedAt: number;
}

export interface WorkspaceFileEntry {
  name: string;
  path: string;
  kind: 'dir' | 'file';
  size: number;
  ext: string;
  mtimeMs: number;
}

export interface WorkspaceFileContent {
  path: string;
  name: string;
  ext: string;
  size: number;
  isBinary: boolean;
  isPreviewable: boolean;
  truncated: boolean;
  content: string;
}

export interface WorkspaceCatalogItem {
  path: string;
  name: string;
  ext: string;
  kind: 'doc' | 'html' | 'image' | 'video' | 'svg';
  size: number;
  mtimeMs: number;
}

export interface WorkspaceCatalog {
  cwd: string;
  docs: WorkspaceCatalogItem[];
  demos: WorkspaceCatalogItem[];
}

export interface DiffLine {
  kind: 'add' | 'del' | 'ctx' | 'hunk';
  oldLine: number | null;
  newLine: number | null;
  text: string;
}

export interface DiffFile {
  path: string;
  status: 'modified' | 'added' | 'deleted' | 'renamed' | 'untracked';
  additions: number;
  deletions: number;
  truncated?: boolean;
  /** 二进制文件或超出读取上限时置真，界面需明确提示“无法逐行核对”。 */
  binary?: boolean;
  /** 改动归属：任务前已有 / 本轮可归属 / 缺少基线无法确认。 */
  ownership?: 'preexisting' | 'task' | 'unknown';
  lines: DiffLine[];
}

export interface WorkspaceDiff {
  cwd: string;
  isGitRepo: boolean;
  branch: string | null;
  upstream: string | null;
  head: string | null;
  files: DiffFile[];
  totalAdditions: number;
  totalDeletions: number;
  capturedAt: number;
  /** 完整清单中的条目总数（含未返回的条目）。 */
  totalFiles: number;
  /** 本次返回的起始偏移。 */
  offset: number;
  /** 本次请求的条目上限。 */
  limit: number;
  /** 是否还有未返回的条目。 */
  truncated: boolean;
}

/** 任务开始时的 Git 基线，用于区分任务前已有改动与本轮可归属改动。 */
export interface GitBaseline {
  head: string | null;
  stagedPaths: string[];
  dirtyPaths: string[];
  capturedAt: number;
}

export interface ProjectInfo {
  name: string;
  path: string;
  isGitRepo: boolean;
  branch: string | null;
  upstream: string | null;
}

export interface ToolAvailability {
  id: 'codex' | 'deepseek' | 'antigravity' | 'trae';
  name: string;
  available: boolean;
  path: string | null;
  reason: string | null;
}

export interface HmrEvent {
  id: string;
  kind: 'connected' | 'update' | 'full-reload' | 'error' | 'file-change';
  timestamp: number;
  summary: string;
  modules: string[];
  cwd?: string;
  durationMs?: number;
}

export interface WorkspaceFileLiveEvent {
  projectId?: string;
  threadId: string;
  cwd: string;
  path: string;
  action: 'write' | 'edit' | 'cmd';
  at: number;
}
