import type { ProjectAgentRun, ProjectCatalogSyncResult, ProjectManagerOverview, ProjectProfile, ProjectWorkItemsOverview, ProjectWorkItemView, ProjectWorkPlanPreview, ProjectWorkPlanImportResult, ProjectMilestonesOverview, ProjectMilestoneView, ProjectTimeOverview, ProjectTimeEntry, ProjectTimeTimer } from '../../shared/project-manager';
import type { LiveAudienceState, LiveMessage, LiveSettings, LiveSnapshot } from '../../shared/live-interaction';
import type { PluginSnapshot, PluginTemplate, QuestionAnswer } from '../../shared/plugins';
import type {
  AttachedDocument,
  BootstrapResponse,
  BrainEntry,
  BrainRecallResult,
  BrainGraphSubgraph,
  BrainStats,
  CryptoExternalStatus,
  CryptoReport,
  CryptoStatusResponse,
  DomainPackSpec,
  HubAssistantOverview,
  HubItem,
  HubMobilePair,
  HubMobileStatus,
  HubTask,
  LegacyNote,
  LegacyOverview,
  LegacySessionDigest,
  LegacyTodo,
  OrchestratedRun,
  PipelineThread,
  ReferencedHubItem,
  StudioProject,
  ThreadMode,
  TrafficBudgetConfig,
  TrafficSummary,
  TunerPolicy,
  WorkDetailResponse,
  WorkOverviewResponse,
  WorkspaceCatalog,
  WorkspaceDiff,
  WorkspaceFileContent,
  WorkspaceFileEntry,
} from './types';

function encodeCwdBase64Url(cwd: string): string {
  const bytes = new TextEncoder().encode(cwd);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/gu, '-').replace(/\//gu, '_').replace(/=+$/u, '');
}

async function requestJson<T>(url: string, init?: RequestInit, errorMessages?: Partial<Record<number, string>>): Promise<T> {
  const res = await fetch(url, { credentials: 'same-origin', ...init });
  const text = await res.text();
  let parsed: unknown = {};
  try {
    parsed = text ? JSON.parse(text) : {};
  } catch {
    throw new Error(`响应解析失败 (HTTP ${String(res.status)})`);
  }
  if (!res.ok) {
    const errObj = parsed && typeof parsed === 'object' && 'error' in parsed ? (parsed as { error?: unknown }).error : undefined;
    const msg = errorMessages?.[res.status] ?? (typeof errObj === 'string' ? errObj : `请求失败 (HTTP ${String(res.status)})`);
    throw new Error(msg);
  }
  return parsed as T;
}

function writeJson<T>(url: string, body: unknown, method = 'POST'): Promise<T> {
  return requestJson<T>(url, {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

export const studioApi = {
  plugins: () => requestJson<PluginSnapshot>('/api/studio/plugins'),
  createPlugin: (input: { id: string; name: string; description: string; template: PluginTemplate; path?: string; pattern?: string; script?: string }) => writeJson<PluginSnapshot>('/api/studio/plugins', input),
  setPluginEnabled: (id: string, enabled: boolean) => writeJson<PluginSnapshot>(`/api/studio/plugins/${encodeURIComponent(id)}`, { enabled }, 'PATCH'),
  removePlugin: (id: string) => requestJson<PluginSnapshot>(`/api/studio/plugins/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  answerQuestion: (threadId: string, questionId: string, answer: QuestionAnswer) => writeJson<PipelineThread>(`/api/studio/threads/${encodeURIComponent(threadId)}/questions/${encodeURIComponent(questionId)}/answer`, answer),
  liveState: () => requestJson<LiveSnapshot>('/api/studio/live/state'),
  livePulse: (speaking: boolean) => writeJson<LiveSnapshot>('/api/studio/live/pulse', { speaking }),
  liveAudience: () => requestJson<LiveAudienceState>('/api/studio/live/audience'),
  configureLive: (patch: Partial<LiveSettings>) => writeJson<LiveSnapshot>('/api/studio/live/settings', patch, 'PATCH'),
  probeLiveOcr: () => writeJson<{ ok: true; port: number }>('/api/studio/live/probe', {}),
  recognizeLiveFrame: (base64: string) => writeJson<LiveSnapshot>('/api/studio/live/frame', { base64 }),
  addLiveMessage: (nickname: string, text: string) => writeJson<LiveMessage>('/api/studio/live/messages', { nickname, text }),
  answerLiveMessage: (id: string) => writeJson<LiveSnapshot>(`/api/studio/live/messages/${encodeURIComponent(id)}/answer`, {}),
  publishLiveMessage: (id: string, answer: string) => writeJson<LiveSnapshot>(`/api/studio/live/messages/${encodeURIComponent(id)}/publish`, { answer }),
  dismissLiveMessage: (id: string) => writeJson<LiveSnapshot>(`/api/studio/live/messages/${encodeURIComponent(id)}/dismiss`, {}),
  adoptLiveMessage: (id: string) => writeJson<LiveMessage>(`/api/studio/live/messages/${encodeURIComponent(id)}/adopt`, {}),
  projectManager: () => requestJson<ProjectManagerOverview>('/api/studio/project-manager', undefined, {
    404: '当前后台尚未加载项目管理接口。请从托盘退出工作台后重新打开；刷新页面不会更新后台。',
  }),
  syncProjectCatalog: (names?: string[]) => writeJson<ProjectCatalogSyncResult>('/api/studio/project-manager/catalog/sync', names ? { names } : {}),
  updateManagedProject: (id: string, patch: Partial<ProjectProfile>) => writeJson<ProjectProfile>(`/api/studio/project-manager/projects/${encodeURIComponent(id)}`, patch, 'PATCH'),
  startProjectAgents: (id: string, request: string) => writeJson<ProjectAgentRun>(`/api/studio/project-manager/projects/${encodeURIComponent(id)}/runs`, { request }),
  projectAgentRun: (id: string) => requestJson<ProjectAgentRun>(`/api/studio/project-manager/runs/${encodeURIComponent(id)}`),
  actProjectAgents: (id: string, action: 'resume' | 'cancel') => writeJson<ProjectAgentRun>(`/api/studio/project-manager/runs/${encodeURIComponent(id)}/${action}`, {}),
  projectWorkItems: (id: string) => requestJson<ProjectWorkItemsOverview>(`/api/studio/project-manager/projects/${encodeURIComponent(id)}/work-items`),
  projectTime: (id: string) => requestJson<ProjectTimeOverview>(`/api/studio/project-manager/projects/${encodeURIComponent(id)}/time`),
  createTimeEntry: (id: string, body: Record<string, unknown>) => writeJson<ProjectTimeEntry>(`/api/studio/project-manager/projects/${encodeURIComponent(id)}/time/entries`, body),
  updateTimeEntry: (id: string, body: Record<string, unknown>) => writeJson<ProjectTimeEntry>(`/api/studio/project-manager/time/entries/${encodeURIComponent(id)}`, body, 'PATCH'),
  actTimeEntry: (id: string, action: 'confirm' | 'void' | 'reopen', body: Record<string, unknown>) => writeJson<ProjectTimeEntry>(`/api/studio/project-manager/time/entries/${encodeURIComponent(id)}/${action}`, body),
  startProjectTimer: (id: string, body: Record<string, unknown>) => writeJson<ProjectTimeTimer>(`/api/studio/project-manager/projects/${encodeURIComponent(id)}/time/timer/start`, body),
  actProjectTimer: (id: string, action: 'pause' | 'resume' | 'finish' | 'discard', body: Record<string, unknown>) => writeJson<unknown>(`/api/studio/project-manager/time/timer/${encodeURIComponent(id)}/${action}`, body),
  projectMilestones: (id: string) => requestJson<ProjectMilestonesOverview>(`/api/studio/project-manager/projects/${encodeURIComponent(id)}/milestones`),
  createProjectMilestone: (id: string, body: Record<string, unknown>) => writeJson<ProjectMilestoneView>(`/api/studio/project-manager/projects/${encodeURIComponent(id)}/milestones`, body),
  updateProjectMilestone: (id: string, body: Record<string, unknown>) => writeJson<ProjectMilestoneView>(`/api/studio/project-manager/milestones/${encodeURIComponent(id)}`, body, 'PATCH'),
  actProjectMilestone: (id: string, action: 'accept' | 'cancel' | 'reopen', body: Record<string, unknown>) => writeJson<ProjectMilestoneView>(`/api/studio/project-manager/milestones/${encodeURIComponent(id)}/${action}`, body),
  createProjectWorkItem: (id: string, body: Record<string, unknown>) => writeJson<ProjectWorkItemView>(`/api/studio/project-manager/projects/${encodeURIComponent(id)}/work-items`, body),
  updateProjectWorkItem: (id: string, body: Record<string, unknown>) => writeJson<ProjectWorkItemView>(`/api/studio/project-manager/work-items/${encodeURIComponent(id)}`, body, 'PATCH'),
  workItemFromPlan: (runId: string, taskId: string) => writeJson<ProjectWorkItemView>(`/api/studio/project-manager/runs/${encodeURIComponent(runId)}/tasks/${encodeURIComponent(taskId)}/work-item`, {}),
  previewWorkPlan: (runId: string, taskId: string, plan: unknown) => writeJson<ProjectWorkPlanPreview>(`/api/studio/project-manager/runs/${encodeURIComponent(runId)}/tasks/${encodeURIComponent(taskId)}/work-plan/preview`, { plan }),
  importWorkPlan: (runId: string, taskId: string, plan: unknown, fingerprint: string) => writeJson<ProjectWorkPlanImportResult>(`/api/studio/project-manager/runs/${encodeURIComponent(runId)}/tasks/${encodeURIComponent(taskId)}/work-plan/import`, { plan, fingerprint }),
  prepareProjectWorkItem: (id: string, revision: number) => writeJson<{ item: ProjectWorkItemView; thread: PipelineThread }>(`/api/studio/project-manager/work-items/${encodeURIComponent(id)}/prepare`, { revision }),
  startProjectWorkItem: (id: string, revision: number) => writeJson<{ item: ProjectWorkItemView; thread: PipelineThread }>(`/api/studio/project-manager/work-items/${encodeURIComponent(id)}/start`, { revision }),
  actProjectWorkItem: (id: string, action: 'stop' | 'submit' | 'accept' | 'rework' | 'cancel' | 'reopen', body: Record<string, unknown>) => writeJson<ProjectWorkItemView>(`/api/studio/project-manager/work-items/${encodeURIComponent(id)}/${action}`, body),
  projectWorkEvidence: (id: string, submissionId: string, evidenceId: string) => requestJson<{ title: string; path: string; sha256: string | null; bytes: number; binary: boolean; content: string | null }>(`/api/studio/project-manager/work-items/${encodeURIComponent(id)}/evidence/${encodeURIComponent(submissionId)}/${encodeURIComponent(evidenceId)}`),
  bootstrap: () => requestJson<BootstrapResponse>('/api/studio/bootstrap'),

  createProject: (input: {
    name?: string;
    cwd?: string;
    folderName?: string;
    createEmptyDir?: boolean;
    description?: string;
    previewUrl?: string | null;
    demoEntry?: string | null;
  }) => writeJson<StudioProject>('/api/studio/projects', input),

  updateProject: (
    id: string,
    patch: { name?: string; description?: string; pinned?: boolean; previewUrl?: string | null; demoEntry?: string | null },
  ) => writeJson<StudioProject>(`/api/studio/projects/${encodeURIComponent(id)}`, patch, 'PATCH'),

  deleteProject: (id: string) =>
    requestJson<{ ok: boolean }>(`/api/studio/projects/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  createThread: (input: { projectId?: string; parentId?: string | null; cwd?: string; title?: string; mode?: ThreadMode; model?: string }) =>
    writeJson<PipelineThread>('/api/studio/threads', input),
  readThread: (id: string) => requestJson<PipelineThread>(`/api/studio/threads/${encodeURIComponent(id)}`),

  updateThread: (id: string, patch: { pinned?: boolean; title?: string; mode?: ThreadMode; model?: string; previewUrl?: string | null }) =>
    writeJson<PipelineThread>(`/api/studio/threads/${encodeURIComponent(id)}`, patch, 'PATCH'),

  deleteThread: (id: string) =>
    requestJson<{ ok: boolean }>(`/api/studio/threads/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  sendMessage: (
    id: string,
    payload: {
      text: string;
      mode?: ThreadMode;
      model?: string;
      document?: AttachedDocument;
      references?: ReferencedHubItem[];
    },
  ) => writeJson<PipelineThread>(`/api/studio/threads/${encodeURIComponent(id)}/messages`, payload),

  reworkThread: (id: string, text = '') =>
    writeJson<PipelineThread>(`/api/studio/threads/${encodeURIComponent(id)}/rework`, { text }),

  resumeThread: (id: string, text = '', extendRounds = 2) =>
    writeJson<PipelineThread>(`/api/studio/threads/${encodeURIComponent(id)}/resume`, { text, extendRounds }),

  getTraffic: () => requestJson<TrafficSummary>('/api/studio/traffic'),

  updateTrafficBudget: (patch: Partial<TrafficBudgetConfig>) =>
    writeJson<{ budget: TrafficBudgetConfig; summary: TrafficSummary }>('/api/studio/traffic/budget', patch, 'PUT'),

  listDomains: () => requestJson<{ domains: DomainPackSpec[] }>('/api/studio/domains'),

  listTunerPolicies: (domainId?: string) =>
    requestJson<{ policies: TunerPolicy[] }>(
      `/api/studio/tuner/policies${domainId ? `?domainId=${encodeURIComponent(domainId)}` : ''}`,
    ),

  rollbackTunerPolicy: (domainId: string, reason?: string) =>
    writeJson<{ restored: TunerPolicy }>('/api/studio/tuner/rollback', { domainId, reason }),

  listOrchestrations: () => requestJson<{ runs: OrchestratedRun[] }>('/api/studio/orchestrate'),

  startOrchestration: (payload: {
    text: string;
    cwd?: string;
    projectId?: string;
    mode?: ThreadMode;
    preferredDomain?: string;
  }) => writeJson<OrchestratedRun>('/api/studio/orchestrate', payload),

  cancelThread: (id: string) =>
    writeJson<PipelineThread>(`/api/studio/threads/${encodeURIComponent(id)}/cancel`, {}),

  pushThread: (id: string, message?: string) =>
    writeJson<PipelineThread>(`/api/studio/threads/${encodeURIComponent(id)}/push`, { message }),

  summarizeThread: (id: string, force = true) =>
    writeJson<PipelineThread>(`/api/studio/threads/${encodeURIComponent(id)}/summarize`, { force }),

  getDiff: (cwd: string, query: { offset?: number; limit?: number; path?: string } = {}) => {
    const params = new URLSearchParams({ cwd });
    if (typeof query.offset === 'number') params.set('offset', String(query.offset));
    if (typeof query.limit === 'number') params.set('limit', String(query.limit));
    if (query.path) params.set('path', query.path);
    return requestJson<WorkspaceDiff>(`/api/studio/diff?${params.toString()}`);
  },

  /** 线程级 Diff：后端会带上该线程的 Git 基线，从而标注每个改动是本轮可归属还是任务前已有。 */
  getThreadDiff: (threadId: string, query: { offset?: number; limit?: number; path?: string } = {}) => {
    const params = new URLSearchParams();
    if (typeof query.offset === 'number') params.set('offset', String(query.offset));
    if (typeof query.limit === 'number') params.set('limit', String(query.limit));
    if (query.path) params.set('path', query.path);
    const qs = params.toString();
    return requestJson<WorkspaceDiff>(
      `/api/studio/threads/${encodeURIComponent(threadId)}/diff${qs ? `?${qs}` : ''}`,
    );
  },

  listFiles: (cwd: string, path = '') =>
    requestJson<{ cwd: string; path: string; entries: WorkspaceFileEntry[] }>(
      `/api/studio/files?cwd=${encodeURIComponent(cwd)}&path=${encodeURIComponent(path)}`,
    ),

  readFile: (cwd: string, path: string) =>
    requestJson<WorkspaceFileContent>(
      `/api/studio/file?cwd=${encodeURIComponent(cwd)}&path=${encodeURIComponent(path)}`,
    ),

  catalog: (cwd: string) =>
    requestJson<WorkspaceCatalog>(`/api/studio/catalog?cwd=${encodeURIComponent(cwd)}`),

  buildPreviewUrl: (previewToken: string, cwd: string, relPath: string) => {
    const cleanRel = relPath
      .replaceAll('\\', '/')
      .replace(/^\/+/u, '')
      .split('/')
      .map(s => encodeURIComponent(s))
      .join('/');
    return `/preview/${encodeURIComponent(previewToken)}/${encodeCwdBase64Url(cwd)}/${cleanRel}`;
  },

  readArtifact: (threadId: string, name: string) =>
    requestJson<{ name: string; content: string }>(
      `/api/studio/threads/${encodeURIComponent(threadId)}/artifacts/${encodeURIComponent(name)}`,
    ),

  uploadDocument: async (file: File): Promise<AttachedDocument> => {
    const base64 = await new Promise<string>((resolveData, rejectData) => {
      const reader = new FileReader();
      reader.onload = () => {
        const res = reader.result;
        if (typeof res !== 'string') {
          rejectData(new Error('无法读取文件'));
          return;
        }
        resolveData(res.slice(res.indexOf(',') + 1));
      };
      reader.onerror = () => rejectData(reader.error ?? new Error('文件读取失败'));
      reader.readAsDataURL(file);
    });
    return writeJson<AttachedDocument>('/api/studio/documents', { name: file.name, base64 });
  },

  legacyOverview: () => requestJson<LegacyOverview>('/api/studio/legacy/overview'),

  legacyNotes: (params: { q?: string; projectId?: string; limit?: number; offset?: number } = {}) => {
    const sp = new URLSearchParams();
    if (params.q) sp.set('q', params.q);
    if (params.projectId) sp.set('projectId', params.projectId);
    if (params.limit) sp.set('limit', String(params.limit));
    if (params.offset) sp.set('offset', String(params.offset));
    return requestJson<{ total: number; notes: LegacyNote[] }>(`/api/studio/legacy/notes?${sp.toString()}`);
  },

  legacyTodos: (params: { q?: string; done?: string; projectId?: string; limit?: number } = {}) => {
    const sp = new URLSearchParams();
    if (params.q) sp.set('q', params.q);
    if (params.done) sp.set('done', params.done);
    if (params.projectId) sp.set('projectId', params.projectId);
    if (params.limit) sp.set('limit', String(params.limit));
    return requestJson<{ total: number; todos: LegacyTodo[] }>(`/api/studio/legacy/todos?${sp.toString()}`);
  },

  legacySessions: (params: { q?: string; limit?: number } = {}) => {
    const sp = new URLSearchParams();
    if (params.q) sp.set('q', params.q);
    if (params.limit) sp.set('limit', String(params.limit));
    return requestJson<{ total: number; sessions: LegacySessionDigest[] }>(`/api/studio/legacy/sessions?${sp.toString()}`);
  },

  legacySessionDetail: (id: string) =>
    requestJson<{ id: string; title: string; cwd: string; date: string; content: string }>(
      `/api/studio/legacy/sessions/${encodeURIComponent(id)}`,
    ),
};

export const hubApi = {
  itemSource: (id: string) => requestJson<HubItem>(`/api/hub/items/${encodeURIComponent(id)}`),
  listItems: (params: { q?: string; kind?: string; status?: string; limit?: number; offset?: number } = {}) => {
    const sp = new URLSearchParams();
    sp.set('limit', String(params.limit ?? 80));
    sp.set('offset', String(params.offset ?? 0));
    if (params.q) sp.set('q', params.q);
    if (params.kind) sp.set('kind', params.kind);
    if (params.status) sp.set('status', params.status);
    return requestJson<{ total: number; items: HubItem[] }>(`/api/hub/items?${sp.toString()}`);
  },

  getItem: (id: string) => requestJson<HubItem>(`/api/hub/items/${encodeURIComponent(id)}`),

  createItem: (input: { title: string; text: string }) =>
    writeJson<{ id: string }>('/api/hub/items', {
      clientId: `studio-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      kind: 'note',
      source: 'studio',
      app: 'Jws 工作台',
      device: 'desktop-studio',
      title: input.title || '工作台随手记',
      text: input.text,
      createdAt: Date.now(),
    }),

  retryItem: (id: string) =>
    writeJson<{ id: string; status: string }>(`/api/hub/items/${encodeURIComponent(id)}/retry`, {}),

  listTasks: (status?: string) =>
    requestJson<{ tasks: HubTask[] }>(`/api/hub/tasks${status ? `?status=${encodeURIComponent(status)}` : ''}`),

  createTask: (input: { title: string; dueAt: number; person?: string; project?: string;
    recurrence?: { frequency: 'daily' | 'weekly' | 'monthly'; interval: number }; clientId?: string }) =>
    writeJson<HubTask>('/api/hub/tasks', input),

  actTask: (id: string, body: Record<string, unknown>) =>
    writeJson<HubTask>(`/api/hub/tasks/${encodeURIComponent(id)}`, body, 'PATCH'),

  assistantOverview: () => requestJson<HubAssistantOverview>('/api/hub/assistant'),

  checkReminders: () => writeJson<HubAssistantOverview>('/api/hub/assistant/check', {}),

  cryptoStatus: () => requestJson<CryptoStatusResponse>('/api/hub/crypto'),

  cryptoReport: (id: string) => requestJson<CryptoReport>(`/api/hub/crypto/reports/${encodeURIComponent(id)}`),

  cryptoCheck: () => writeJson<unknown>('/api/hub/crypto/check', {}),

  cryptoSettings: (values: Record<string, unknown>) => writeJson<unknown>('/api/hub/crypto/settings', values),

  cryptoReadAlert: (id: string) => writeJson<unknown>(`/api/hub/crypto/alerts/${encodeURIComponent(id)}/read`, {}),

  externalStatus: () => requestJson<CryptoExternalStatus>('/api/hub/external'),

  workOverview: () => requestJson<WorkOverviewResponse>('/api/hub/work'),

  workCreate: (input: { text?: string; itemId?: string }) =>
    writeJson<{ id: string; status: string; title: string }>('/api/hub/work', input),

  workDetail: (id: string) => requestJson<WorkDetailResponse>(`/api/hub/work/${encodeURIComponent(id)}`),

  workAct: (id: string, body: { action: string; actionId?: string }) =>
    writeJson<{ ok: boolean; status: string }>(`/api/hub/work/${encodeURIComponent(id)}/act`, body),

  workArtifact: (rootId: string, artifactId: string) =>
    requestJson<{ title: string; content: string }>(
      `/api/hub/work/${encodeURIComponent(rootId)}/artifacts/${encodeURIComponent(artifactId)}`,
    ),

  memories: () =>
    requestJson<{
      people: Array<{ name: string; tasks: number; open: number }>;
      projects: Array<{ name: string; tasks: number; open: number }>;
    }>('/api/hub/memory'),

  mobileStatus: () => requestJson<HubMobileStatus>('/api/hub/mobile/admin'),

  mobileSettings: (body: { enabled?: boolean; endpoint?: string }) =>
    writeJson<HubMobileStatus>('/api/hub/mobile/admin/settings', body),

  mobileIssuePair: (endpoint?: string) =>
    writeJson<HubMobilePair>('/api/hub/mobile/admin/pair', endpoint ? { endpoint } : {}),

  mobileTestDevice: (id: string) =>
    writeJson<unknown>(`/api/hub/mobile/admin/devices/${encodeURIComponent(id)}/test`, {}),

  mobileRevokeDevice: (id: string) =>
    writeJson<unknown>(`/api/hub/mobile/admin/devices/${encodeURIComponent(id)}/revoke`, {}),

  brainStats: () => requestJson<BrainStats>('/api/hub/brain/stats'),
  brainEntry: (id: string) => requestJson<BrainEntry>(`/api/hub/brain/entries/${encodeURIComponent(id)}`),

  brainEntries: (params: { scopeType?: 'global' | 'domain' | 'project'; scopeId?: string } = {}) => {
    const q = new URLSearchParams();
    if (params.scopeType) q.set('scopeType', params.scopeType);
    if (params.scopeId) q.set('scopeId', params.scopeId);
    const qs = q.toString();
    return requestJson<{ entries: BrainEntry[] }>(`/api/hub/brain/entries${qs ? `?${qs}` : ''}`);
  },

  brainGraph: (params: { scopeType?: 'global' | 'domain' | 'project'; scopeId?: string } = {}) => {
    const q = new URLSearchParams();
    if (params.scopeType) q.set('scopeType', params.scopeType);
    if (params.scopeId) q.set('scopeId', params.scopeId);
    const qs = q.toString();
    return requestJson<BrainGraphSubgraph>(`/api/hub/brain/graph${qs ? `?${qs}` : ''}`);
  },

  brainPromote: (entryId: string, targetScopeType: 'global' | 'domain' = 'global', targetScopeId?: string) =>
    writeJson<BrainEntry>('/api/hub/brain/promote', { entryId, targetScopeType, targetScopeId }),

  brainRemember: (payload: {
    scopeType: 'global' | 'domain' | 'project';
    scopeId?: string;
    kind: 'fact' | 'lesson' | 'preference' | 'knowledge' | 'episode' | 'entity';
    title: string;
    content: string;
    tags?: string[];
  }) => writeJson<BrainEntry>('/api/hub/brain/entries', payload),

  brainRecall: (payload: { query: string; projectId?: string; domainId?: string; graphHops?: 0 | 1 | 2 }) =>
    writeJson<BrainRecallResult>('/api/hub/brain/recall', payload),

  brainBackfill: () =>
    writeJson<{ scanned: number; ingested: number; skippedUnchanged: number; errors: string[]; deferred?: number; skippedSensitive?: number }>('/api/hub/brain/backfill', {}),

  sendCommand: (payload: { device: 'web' | 'desktop'; modality: 'text' | 'voice' | 'hotkey'; text: string; projectId?: string }) =>
    writeJson<{ id: string; intent: string; domains: string[]; summary: string; data: Record<string, unknown> }>(
      '/api/hub/command',
      {
        device: payload.device,
        modality: payload.modality,
        text: payload.text,
        activeContext: payload.projectId ? { projectId: payload.projectId } : undefined,
      },
    ),
};
