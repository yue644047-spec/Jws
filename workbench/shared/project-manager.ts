export type ProjectAgentRole = 'collect' | 'analyze' | 'algorithm' | 'decompose';
export type ManagedProjectStatus = 'planned' | 'active' | 'paused' | 'completed';
export const ENGINEERING_PROJECT_KINDS = ['代码工程', '公共组件', '集成部署'] as const;
export const RESEARCH_PROJECT_KINDS = ['研究实验', '方案设计', '知识资料'] as const;
export interface ProjectCatalogEntry {
  name: string;
  path: string;
  canonicalPath: string;
  codeRoot: string;
  category: string;
  kind: string;
  summary: string;
  stack: string[];
  stage: string;
  nextStep: string;
  sources: string[];
  enrollable: boolean;
  available: boolean;
}
export interface ProjectCatalogSnapshot { asOfDate: string; entries: ProjectCatalogEntry[]; }
export interface ProjectCatalogSyncResult { created: number; existing: number; managedProjects: number; referenceEntries: number; }
export interface ProjectProfile {
  projectId: string;
  goal: string;
  priority: 'high' | 'normal' | 'low';
  status: ManagedProjectStatus;
  targetDate: string | null;
  blockers: string;
  nextStep: string;
  updatedAt: number;
}
export interface ProjectAgentTask {
  id: string;
  role: ProjectAgentRole;
  title: string;
  instruction: string;
  dependsOn: string[];
  acceptance: string;
  status: 'pending' | 'running' | 'completed' | 'failed';
  output: string;
  error: string | null;
  startedAt: number | null;
  finishedAt: number | null;
}
export interface ProjectAgentSource { id: string; path: string; excerpt: string; }
export interface ProjectAgentRun {
  id: string;
  projectId: string;
  request: string;
  status: 'planning' | 'running' | 'completed' | 'failed' | 'interrupted' | 'cancelled';
  summary: string;
  tasks: ProjectAgentTask[];
  sources: ProjectAgentSource[];
  error: string | null;
  createdAt: number;
  updatedAt: number;
}
export interface ManagedProjectView {
  id: string;
  name: string;
  cwd: string;
  description: string;
  enrolledAt: number;
  profile: ProjectProfile;
  catalog: ProjectCatalogEntry | null;
  activity: { running: number; attention: number; completed: number; latestAt: number | null; latestTitle: string | null; latestThreadId: string | null; };
  delivery?: ProjectDeliverySummary;
}
export interface ProjectManagerOverview {
  projects: ManagedProjectView[];
  runs: ProjectAgentRun[];
  generatedAt: number;
  catalog: ProjectCatalogSnapshot | null;
}

export type ProjectWorkStatus = 'planned' | 'in_progress' | 'review' | 'accepted' | 'cancelled';
export type ProjectDeliveryKind = 'implementation' | 'document';
export interface ProjectRequirement {
  version: number; title: string; description: string; criteria: string[]; deliveryKind: ProjectDeliveryKind;
  dependsOn: string[]; reason: string; at: number;
}
export interface ProjectWorkSource { runId: string; taskId: string; outputHash: string; importId?: string; planTaskKey?: string; }
export interface ProjectDependencyRef { itemId: string; requirementVersion: number; acceptanceId: string; }
export interface ProjectWorkExecution {
  threadId: string; requirementVersion: number; generation: number; upstream: ProjectDependencyRef[]; createdAt: number;
}
export interface ProjectDeliveryEvidence {
  id: string; kind: 'artifact' | 'workspace'; title: string; path: string; sha256: string | null; bytes: number;
  stageId?: string;
}
export interface ProjectWorkSubmission {
  id: string; requirementVersion: number; generation: number; threadId: string; threadRound: number;
  upstream: ProjectDependencyRef[]; evidence: ProjectDeliveryEvidence[]; note: string; createdAt: number;
}
export interface ProjectWorkReview {
  id: string; decision: 'accepted' | 'rework'; requirementVersion: number; generation: number;
  note: string; checkedCriteria: number[]; submission: ProjectWorkSubmission | null; at: number;
}
export interface ProjectWorkItem {
  id: string; projectId: string; revision: number; requirementVersion: number; generation: number;
  title: string; description: string; criteria: string[]; deliveryKind: ProjectDeliveryKind;
  status: ProjectWorkStatus; dependsOn: string[]; milestone: string | null; targetDate: string | null;
  priority: 'high' | 'normal' | 'low'; estimatedMinutes: number; actualMinutes: number;
  source: ProjectWorkSource | null; requirements: ProjectRequirement[]; executions: ProjectWorkExecution[];
  submission: ProjectWorkSubmission | null; submissions: ProjectWorkSubmission[]; acceptanceId: string | null; reviews: ProjectWorkReview[]; feedback: string;
  history: Array<{ id: string; type: string; text: string; at: number }>; createdAt: number; updatedAt: number;
}
export interface ProjectWorkItemView extends ProjectWorkItem {
  blockedBy: Array<{ id: string; title: string }>;
  execution: { threadId: string; status: string; round: number; reviewDecision: string | null; lastError: string | null } | null;
  deliveryIssue: string | null;
}
export interface ProjectDeliverySummary {
  total: number; accepted: number; cancelled: number; blocked: number; percent: number | null;
  estimatedMinutes: number; actualMinutes: number;
  milestones: Array<{ name: string; total: number; accepted: number; percent: number }>;
}
export interface ProjectWorkItemsOverview { items: ProjectWorkItemView[]; summary: ProjectDeliverySummary; error?: string; }

export interface ProjectWorkPlanTask {
  key: string; title: string; description: string; criteria: string[]; deliveryKind: ProjectDeliveryKind; dependsOn: string[];
  milestone: string | null; targetDate: string | null; priority: 'high' | 'normal' | 'low'; estimatedMinutes: number;
}
export interface ProjectWorkPlan { version: 1; summary: string; tasks: ProjectWorkPlanTask[]; }
export interface ProjectWorkPlanImport {
  id: string; projectId: string; source: ProjectWorkSource; fingerprint: string; plan: ProjectWorkPlan;
  items: Array<{ key: string; id: string }>; createdAt: number;
}
export interface ProjectWorkPlanPreview {
  plan: ProjectWorkPlan; fingerprint: string; imported: ProjectWorkPlanImport | null; warnings: string[];
  counts: { items: number; dependencies: number; milestones: number; estimatedMinutes: number };
}
export interface ProjectWorkPlanImportResult { batch: ProjectWorkPlanImport; items: ProjectWorkItemView[]; created: boolean; }

export interface ProjectMilestonePlan {
  name: string; goal: string; criteria: string[]; workItemIds: string[]; dependsOn: string[];
  startDate: string | null; targetDate: string | null;
}
export interface ProjectMilestoneReview {
  id: string; version: number; note: string; checkedCriteria: number[]; at: number; plan: ProjectMilestonePlan;
  items: Array<{ id: string; requirementVersion: number; acceptanceId: string }>;
  upstream: Array<{ id: string; reviewId: string }>;
}
export interface ProjectMilestone extends ProjectMilestonePlan {
  id: string; projectId: string; revision: number; version: number; status: 'planned' | 'accepted' | 'cancelled';
  acceptanceId: string | null; reviews: ProjectMilestoneReview[];
  versions: Array<{ version: number; plan: ProjectMilestonePlan; reason: string; at: number }>;
  history: Array<{ id: string; type: string; text: string; at: number }>;
  createdAt: number; updatedAt: number;
}
export interface ProjectMilestoneView extends ProjectMilestone {
  effectiveStatus: 'planned' | 'ready' | 'accepted' | 'needs_review' | 'cancelled'; canAccept: boolean;
  acceptanceFingerprint: string;
  progress: { total: number; accepted: number; percent: number | null };
  blockedBy: Array<{ id: string; name: string }>; issues: string[]; overdue: boolean;
}
export interface ProjectMilestonesOverview {
  items: ProjectMilestoneView[]; workItems: ProjectWorkItemView[];
  summary: { total: number; accepted: number; cancelled: number; percent: number | null };
}

export interface ProjectTimeSegment { startAt: number; endAt: number; }
export interface ProjectTimeEntry {
  id: string; projectId: string; workItemId: string | null; timerId?: string; source: 'manual' | 'timer'; status: 'draft' | 'confirmed' | 'void';
  revision: number; note: string; segments: ProjectTimeSegment[]; createdAt: number; updatedAt: number;
  history: Array<{ type: string; note: string; entryNote: string; workItemId: string | null; status: 'draft' | 'confirmed' | 'void'; at: number; segments: ProjectTimeSegment[] }>;
}
export interface ProjectTimeTimer {
  id: string; projectId: string; workItemId: string | null; revision: number; state: 'running' | 'paused' | 'recovery';
  segments: ProjectTimeSegment[]; activeSince: number | null; checkpointAt: number; note: string; createdAt: number; updatedAt: number;
}
export interface ProjectTimeOverview {
  entries: ProjectTimeEntry[]; timer: ProjectTimeTimer | null; workItems: ProjectWorkItemView[]; now: number;
  error?: string;
  summary: { confirmedSeconds: number; draftSeconds: number; legacyMinutes: number; byDay: Array<{ date: string; seconds: number }>; byWorkItem: Array<{ workItemId: string | null; seconds: number }> };
}
