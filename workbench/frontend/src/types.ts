import type { AgentPlan, AgentQuestion } from '../../shared/plugins.ts';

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
  /** 本轮可归属且已审阅的改动路径；安全推送只允许提交这些文件。 */
  reviewedPaths?: string[];
  /** 审阅时的文件内容指纹，用于拒绝验收后被二次修改的文件。 */
  reviewedHashes?: Record<string, string>;
  /** 当前阶段，用于中断后从实际阶段恢复。 */
  currentStage?: string | null;
  /** 中断类型，用于区分截断、验收工具故障、无结论与取消。 */
  interruptKind?: string | null;
}

export interface TrafficBudgetConfig {
  dailyTokenLimit: number;
  threadTokenLimit: number;
  rpmLimit: number;
  warningRatio: number;
  maxRetriesOnRateLimit: number;
}

export interface TrafficSummary {
  dayKey: string;
  todayCalls: number;
  todayTokens: number;
  dailyTokenLimit: number;
  todayUsageRatio: number;
  warningTriggered: boolean;
  budgetExceeded: boolean;
  rpmCurrent: number;
  rpmLimit: number;
  budget: TrafficBudgetConfig;
  byProvider: Array<{ provider: string; calls: number; errors: number; totalTokens: number; avgDurationMs: number }>;
  byDomain: Record<string, { calls: number; totalTokens: number }>;
}

export interface BrainEntry {
  id: string;
  scopeType: 'global' | 'domain' | 'project';
  scopeId: string;
  kind: string;
  title: string;
  content: string;
  tags: string[];
  confidence: number;
  hitCount: number;
  originScope?: string;
  updatedAt: number;
  sourceRefs?: BrainSourceRef[];
  status?: 'active' | 'superseded' | 'archived';
}

export interface BrainSourceRef {
  sourceType: string; path: string; recordId?: string; at: number;
}

export interface BrainCitation {
  entryId: string; title: string; scopeType: 'global' | 'domain' | 'project'; scopeId: string;
  quote: string; entryUpdatedAt: number; contentHash: string; chunkId?: string; chunkIndex?: number;
  sourceRefs: BrainSourceRef[];
}

export interface BrainRecallResult {
  query: string;
  global: Array<{ entry: BrainEntry; score: number; matchedBy: string[]; snippet: string; citation?: BrainCitation }>;
  domain: BrainRecallResult['global'];
  project: BrainRecallResult['global'];
  graphContext: Array<{ from: string; relation: string; to: string; scope: string }>;
  contextText: string; estimatedTokens: number;
  retrieval?: { mode: 'semantic' | 'local'; embeddingModel: string; embeddingDimensions: number; reason?: string;
    scannedEntries: number; scannedChunks: number; skippedIncompatible: number };
}

export interface BrainStats {
  backend: 'mysql' | 'local';
  totalEntries: number;
  totalChunks: number;
  totalEntities: number;
  totalRelations: number;
  byScope: { global: number; domain: number; project: number };
  projects: string[];
  domains: string[];
}

export interface BrainGraphSubgraph {
  entities: Array<{ id: string; scopeType: string; scopeId: string; entityType: string; name: string; summary: string; weight: number }>;
  relations: Array<{ id: string; scopeType: string; scopeId: string; fromEntityId: string; toEntityId: string; relationType: string; weight: number }>;
}

export interface TunerPolicy {
  id: string;
  domainId: string;
  version: number;
  guidanceAdditions: string[];
  preferredMaxAutoRounds: number;
  status: 'active' | 'rolled_back' | 'superseded';
  locked: boolean;
  reason: string;
  baselineFirstPassRate: number | null;
  createdAt: number;
}

export interface DomainPackSpec {
  id: string;
  name: string;
  description: string;
  defaultBudgetTokens: number;
  defaultMaxAutoRounds: number;
}

export interface OrchestratedStep {
  id: string;
  domainId: string;
  domainName: string;
  instruction: string;
  dependsOn: string[];
  status: 'pending' | 'running' | 'completed' | 'waiting_human' | 'failed';
  threadId: string | null;
  summary: string;
  error: string | null;
}

export interface OrchestratedRun {
  id: string;
  title: string;
  rawText: string;
  cwd: string;
  projectId: string | null;
  mode: ThreadMode;
  status: 'running' | 'completed' | 'waiting_human' | 'failed';
  steps: OrchestratedStep[];
  createdAt: number;
  updatedAt: number;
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
  /** 二进制文件或超出读取上限，界面需提示无法逐行核对。 */
  binary?: boolean;
  /** 改动归属：任务开始前已有 / 本轮可归属 / 缺少基线无法确认。 */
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

export interface BootstrapResponse {
  jwsRoot: string;
  projectsRoot: string;
  devMode: boolean;
  previewToken: string;
  defaultProvider: string;
  defaultModel: string;
  models?: string[];
  projects: ProjectInfo[];
  studioProjects: StudioProject[];
  tools: ToolAvailability[];
  threads: PipelineThread[];
  traffic?: TrafficSummary;
  hmr: HmrEvent[];
}

export interface HubItem {
  id: string;
  kind: string;
  source: string;
  app?: string | null;
  device?: string | null;
  title: string;
  text: string;
  url?: string | null;
  image?: string | null;
  status: 'new' | 'processing' | 'done' | 'failed' | string;
  createdAt: number;
  receivedAt: number;
  merged?: number;
  ai?: {
    category: string;
    title: string;
    summary: string;
    tags: string[];
    actions: string[];
  } | null;
  error?: string | null;
}

export interface HubTask {
  id: string;
  title: string;
  kind: 'commitment' | 'request' | 'meeting' | 'pickup' | 'todo' | string;
  status: 'open' | 'review' | 'waiting' | 'done' | 'cancelled' | string;
  person?: string | null;
  project?: string | null;
  dueAt?: number | null;
  remindAt?: number | null;
  followUp?: { waitingFor: string; waitingOn: string; nextCheckAt: number | null };
  recurrence?: { seriesId: string; index: number };
  recurrenceSeries?: {
    id: string; frequency: 'daily' | 'weekly' | 'monthly'; interval: number; anchorAt: number;
    timeZone: string; duePrecision: 'minute' | 'day'; reminderOffsetMs: number; createdAt: number; stoppedAt: number | null;
  };
  revision: number;
  reason?: string;
  evidence: Array<{ itemId: string; quote: string; createdAt: number }>;
  preparation?: {
    draft: string;
    notice?: string;
    editedAt?: number;
    materials: Array<{ itemId: string; title: string; excerpt: string; reason: string }>;
    nextSteps: string[];
    citations?: BrainCitation[];
    knowledge?: { state: 'ready' | 'unavailable'; message: string; preparedAt: number };
  } | null;
  history: Array<{ id: string; at: number; text: string; type?: string }>;
  createdAt: number;
  updatedAt?: number;
}

export interface HubAssistantOverview {
  now: number;
  day?: string;
  timeZone: string;
  briefing: string;
  summary: {
    open: number;
    dueToday: number;
    overdue: number;
    review: number;
    completedToday: number;
    waiting?: number;
    followUpsToday?: number;
  };
  error?: string;
  reminderError?: string | null;
  reminderBudget?: { used: number; limit: number };
  memories?: {
    people: Array<{ name: string; tasks: number; open: number }>;
    projects: Array<{ name: string; tasks: number; open: number }>;
  };
  activity?: Array<{ id: string; at: number; text: string }>;
}

export interface CryptoEvidence {
  id: string;
  title: string;
  text: string;
  url: string;
  at: number | null;
  kind?: string;
}

export interface CryptoPrediction {
  days: number;
  direction: 'up' | 'down' | 'range' | 'insufficient';
  confidence: 'low' | 'medium' | 'high';
  thesis: string;
  trigger: string;
  invalidation: string;
  risks: string[];
  evidenceIds: string[];
  basis: 'model' | 'unavailable';
  factors?: {
    technical?: { direction: string; reason: string; evidenceIds?: string[] };
    news?: { direction: string; impact?: string; reason: string; evidenceIds?: string[] };
    weights?: { news: number; technical: number };
    fusionReason?: string;
    weightPolicy?: { version: string; regime: string; reasons?: string[] };
  };
}

export interface CryptoTechnicalFrame {
  period: string;
  fresh?: boolean;
  direction?: string;
  close: number | null;
  ema12: number | null;
  ema26: number | null;
  rsi14: number | null;
  macd: number | null;
  signal: number | null;
  atr14: number | null;
  support: number | null;
  resistance: number | null;
}

export interface CryptoOutlook {
  coin: string;
  asOf: number | null;
  quality?: string;
  spot: number | null;
  spotAt: number | null;
  close: number | null;
  ma20?: number | null;
  ma60?: number | null;
  bias: 'bullish' | 'bearish' | 'mixed' | 'insufficient';
  return7d: number | null;
  return30d: number | null;
  modelSummary: string | null;
  predictions?: CryptoPrediction[];
  bullish: Array<{ text: string; evidenceIds: string[] }>;
  bearish: Array<{ text: string; evidenceIds: string[] }>;
  reasons: Array<{ text: string; evidenceIds: string[] }>;
  scenarios: Array<{ name: string; trigger: string; invalidation: string }>;
  hourly?: {
    asOf: number | null;
    return24h: number | null;
    rsi14: number | null;
    volatility24h: number | null;
    ma6: number | null;
    ma24: number | null;
    volumeRatio24h: number | null;
  };
  technical?: {
    regime: string;
    reason: string;
    frames: CryptoTechnicalFrame[];
  };
  positioning?: {
    fundingRate?: number;
    fundingAt?: number;
    openInterestUsd?: number;
    openInterestChangePct?: number;
    previousAt?: number;
  };
}

export interface CryptoSourceStatus {
  id: string;
  name: string;
  url: string;
  kind?: string;
  ok: boolean;
  at: number;
  error: string;
  count: number;
}

export interface CryptoReport {
  id: string;
  at: number;
  forecastAt?: number;
  mode?: 'rules' | 'model-api' | string;
  model?: { provider: string; model: string } | null;
  modelError?: string;
  daily?: { key: string; primary: boolean; primaryCoins?: string[] };
  evidence: CryptoEvidence[];
  sources: CryptoSourceStatus[];
  outlooks: CryptoOutlook[];
  macro: Array<{ id: string; name: string; date: string | null; value: number | null; change5: number | null; stale: boolean; url: string }>;
  stages?: Array<{ role: string; status: string; summary: string; at: number }>;
  news?: CryptoNewsRow[];
}

export interface CryptoNewsRow {
  id: string;
  type: string;
  title: string;
  excerpt: string;
  url: string;
  coins: string[];
  publishers: string[];
  publishedAt: number | null;
  updatedAt?: number | null;
  datePrecision?: string;
  topics: string[];
  sourceIds?: string[];
  chinese?: { status: string; title: string; excerpt: string; at?: number };
}

export interface CryptoAlert {
  id: string;
  reportId: string | null;
  at: number;
  expiresAt: number;
  title: string;
  reason: string;
  evidenceIds: string[];
  itemId: string | null;
  readAt: number | null;
  delivery: string;
  error: string;
  phase?: string;
  priority?: string;
}

export interface CryptoStatusResponse {
  settings: { enabled: boolean; intervalMs: number; useModel: boolean; notify: boolean; dailyLimit: number };
  busy: boolean;
  run: {
    id: string;
    startedAt: number;
    finishedAt: number | null;
    status: string;
    error: string;
    stages: Array<{ role: string; status: string; summary: string; at: number }>;
  } | null;
  report: CryptoReport | null;
  reports: Array<{ id: string; at: number; mode?: string }>;
  news: CryptoNewsRow[];
  alerts: CryptoAlert[];
  learning?: {
    asOf?: number;
    policyVersion?: string;
    sampleCount: number;
    note?: string;
    byCoin?: Array<{
      coin: string;
      sampleCount: number;
      matched: number;
      recommendedWeights?: { news: number; technical: number };
      news?: { correct: number; samples: number };
      technical?: { correct: number; samples: number };
      lessons?: string[];
    }>;
  };
  dailySamples: Array<{
    id: string;
    at: number;
    dailyKey?: string;
    primary?: boolean;
    outlooks: Array<{ coin: string; close?: number | null; predictions?: CryptoPrediction[] }>;
  }>;
  reviews: Array<{
    reportId: string;
    coin: string;
    days: number;
    evaluatedAt: number;
    priceAt: number;
    start?: number;
    end?: number;
    change: number;
    matched: boolean | null;
    predictionDirection?: string;
    basis?: string;
    primary?: boolean;
    outcome: string;
  }>;
  reviewStats: {
    evaluated: number;
    directional: number;
    matched: number;
    pending: number;
    dailyEvaluated: number;
    dailyMatched: number;
    dailyPending: number;
  };
  localization?: { total: number; ready: number; failed: number };
  delivery?: { desktop: boolean; mobile: boolean };
  intelligence: {
    at: number | null;
    newsIntervalMs: number;
    busy?: boolean;
    error: string;
    sources: CryptoSourceStatus[];
    events: Array<{
      id: string;
      title: string;
      description: string;
      stage: string;
      risk: string;
      publishers: string[];
      publishedAt: number;
      firstSeenAt: number;
      url: string;
      updatedAt: number;
    }>;
    calendar: Array<{
      id: string;
      title: string;
      at: number;
      timePrecision?: string;
      source: string;
      observedAt: number;
      note: string;
      url: string;
    }>;
  };
  model: { provider: string; model: string } | null;
  modelApiError: string | null;
  modeDescription: string;
}

export interface OkxQuote {
  symbol: string;
  last: number;
  open24h: number;
  high24h: number;
  low24h: number;
  change24h: number;
  at: number;
}

export interface CryptoExternalStatus {
  enabled: boolean;
  running: boolean;
  intervalMs: number;
  cooldownMs: number;
  notify: boolean;
  lastTickAt: number | null;
  lastError: string;
  ticks: number;
  symbols: Array<{ symbol: string; quote: OkxQuote | null }>;
  rules: Array<{ symbol: string; type: string; value: number; armed: boolean; lastTriggeredAt: number | null }>;
  recent: Array<{ itemId: string; title: string; at: number }>;
}

export interface WorkRootSummary {
  id: string;
  title: string;
  goal: string;
  role: string;
  status: string;
  createdAt: number;
  updatedAt: number;
  childCount: number;
  artifactCount: number;
  pendingActions: number;
  output?: { summary?: string; nextSteps?: string[] } | null;
  failure?: { message?: string } | null;
}

export interface WorkOverviewResponse {
  roots: WorkRootSummary[];
  stats: Record<string, number>;
  recentEvents: Array<{ id: string; at: number; kind: string; text: string }>;
  running: boolean;
}

export interface WorkDetailResponse {
  root: WorkRootSummary;
  tasks: Array<{
    id: string;
    role: string;
    title: string;
    status: string;
    output?: { summary?: string; nextSteps?: string[] } | null;
    failure?: { message?: string } | null;
  }>;
  events: Array<{ id: string; at: number; kind: string; text: string }>;
  artifacts: Array<{ id: string; title: string; createdAt: number }>;
  actions: Array<{ id: string; kind: string; target: string; title?: string; body?: string; status: string }>;
}

export interface HubMobileStatus {
  settings: { enabled: boolean; endpoint: string };
  quietHours: number[];
  timeZone: string;
  cryptoDailyLimit: number;
  taskDailyLimit: number;
  available: boolean;
  suggestedEndpoints: string[];
  pairings: Array<{ id: string; expiresAt: number; consumedAt: number | null }>;
  devices: Array<{
    id: string;
    label: string;
    platform: string;
    connected: boolean;
    revokedAt: number | null;
    lastSeenAt: number | null;
    lastDisplayedAt: number | null;
    lastOpenedAt: number | null;
    error: string;
  }>;
  notices: Array<{
    id: string;
    category: string;
    title: string;
    createdAt: number;
    expiresAt: number;
    targets: Array<{
      deviceId: string;
      openedAt: number | null;
      displayedAt: number | null;
      blockedAt: number | null;
      lastOfferedAt: number | null;
    }>;
  }>;
}

export interface HubMobilePair {
  protocol: string;
  endpoint: string;
  pairId: string;
  pairingCode: string;
  expiresAt: number;
}

export interface LegacyOverview {
  available: boolean;
  counts: {
    notes: number;
    todos: number;
    openTodos: number;
    projects: number;
    spaces: number;
    agents: number;
    sessions: number;
  };
  projects: Array<{ id: string; name: string; template?: string; workspacePath?: string | null; updatedAt?: number }>;
  spaces: Array<{ id: string; name: string; description?: string }>;
  agents: Array<{ id: string; name: string; preset?: string; module?: string; prompt?: string; enabled?: boolean }>;
}

export interface LegacyNote {
  id: string;
  title: string;
  content: string;
  folder?: string | null;
  kind?: string | null;
  tags: string[];
  projectId?: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface LegacyTodo {
  id: string;
  text: string;
  done: boolean;
  date?: string | null;
  due?: string | null;
  projectId?: string | null;
  createdAt: number;
}

export interface LegacySessionDigest {
  id: string;
  title: string;
  cwd: string;
  start: number;
  date: string;
  tags: string[];
  hasDigest: boolean;
}
