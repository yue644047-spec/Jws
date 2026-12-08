export type ApprovalPolicy = 'strict' | 'balanced' | 'managed';

export type RunStatus =
  | 'discussing'
  | 'planning'
  | 'running'
  | 'merging_packaging'
  | 'awaiting_user'
  | 'accepted'
  | 'merged'
  | 'interrupted'
  | 'needs_intervention'
  | 'failed';

export type DirectorProjectLifecycle = 'active' | 'delivered' | 'archived';

export type FlowNodeStatus =
  | 'pending'
  | 'queued'
  | 'running'
  | 'reviewing'
  | 'completed'
  | 'stale'
  | 'blocked';

export type TaskAttemptStatus =
  | 'queued'
  | 'running'
  | 'verifying'
  | 'reviewing'
  | 'passed'
  | 'rework'
  | 'timed_out'
  | 'interrupted'
  | 'failed';

export type ApprovalGateKind =
  | 'freeze_plan'
  | 'external_action'
  | 'test_change'
  | 'merge_conflict'
  | 'stale_reassess'
  | 'final_delivery'
  | 'skill_install';

export type ApprovalGateStatus = 'pending' | 'approved' | 'rejected' | 'expired';

export type ApprovalDecisionBy = 'user' | 'ai_reviewer' | 'policy_auto';

export interface FlowNode {
  id: string;
  title: string;
  plainSummary: string;
  inputs: string[];
  outputs: string[];
  acceptanceCriteria: string[];
  budgetLimitUsd: number;
  timeoutMs: number;
  assignedAgentId?: string;
  requiredSkills?: string[];
  status: FlowNodeStatus;
  latestAttemptId?: string;
  artifactIds: string[];
  retryCount: number;
}

export interface LoadedSkillExcerpt {
  id: string;
  name: string;
  source: 'local' | 'authored';
  sha256: string;
  excerpt: string;
}

export interface FlowNodeEditablePatch {
  title?: string;
  plainSummary?: string;
  inputs?: string[];
  outputs?: string[];
  assignedAgentId?: string;
}

export interface FlowEdge {
  id: string;
  from: string;
  to: string;
  label?: string;
}

export type FlowKind =
  | 'execution'
  | 'blueprint'
  | 'research'
  | 'gameplay'
  | 'frontend'
  | 'backend'
  | 'art_audio'
  | 'qa'
  | 'release';

export interface FlowGraph {
  id: string;
  projectId: string;
  title: string;
  kind?: FlowKind;
  summary?: string;
  upstreamFlowIds?: string[];
  version: number;
  nodes: FlowNode[];
  edges: FlowEdge[];
  updatedAt: number;
}

export type FlowPatchOperation =
  | { op: 'add_node'; node: Omit<FlowNode, 'status' | 'latestAttemptId' | 'artifactIds' | 'retryCount'> }
  | { op: 'update_node'; nodeId: string; patch: FlowNodeEditablePatch }
  | { op: 'add_edge'; id?: string; from: string; to: string; label?: string }
  | { op: 'remove_edge'; edgeId: string };

export interface FlowPatchRequest {
  flowId: string;
  baseVersion: number;
  opId: string;
  actor: 'project_lead' | 'user';
  operations: FlowPatchOperation[];
}

export interface ProtectedTestEntry {
  path: string;
  sha256: string;
}

export interface RunContextSnapshot {
  id: string;
  flowId: string;
  flowVersion: number;
  criteriaSha256: string;
  protectedTests: ProtectedTestEntry[];
  agentVersions: Record<string, string>;
  modelParamsJson: string;
  resourceVersions: Array<{ name: string; version: string; sha256: string }>;
  createdAt: number;
}

export interface Run {
  id: string;
  projectId: string;
  flowId: string;
  snapshotId: string;
  baseCommitSha: string;
  integrationBranch: string;
  status: RunStatus;
  reservedBudgetUsd: number;
  actualCostUsd: number;
  budgetLimitUsd: number;
  summary?: string;
  startedAt: number;
  finishedAt?: number;
}

export interface TaskAttempt {
  id: string;
  runId: string;
  nodeId: string;
  agentId: string;
  modelAdapter: string;
  attemptIndex: number;
  worktreePath: string;
  branchName: string;
  idempotencyKey: string;
  status: TaskAttemptStatus;
  timeoutMs: number;
  costUsd: number;
  errorSummary?: string;
  startedAt: number;
  finishedAt?: number;
}

export interface ToolInvocation {
  id: string;
  attemptId: string;
  gateId?: string;
  toolName: string;
  argsSummary: string;
  argsSha256: string;
  idempotencyKey: string;
  riskLevel: 'read_only' | 'workspace_write' | 'external_side_effect';
  status: 'pending' | 'running' | 'succeeded' | 'failed' | 'unknown_after_timeout';
  resultSummary?: string;
  createdAt: number;
  finishedAt?: number;
}

export interface UsageLedger {
  id: string;
  runId: string;
  attemptId: string;
  modelAdapter: string;
  providerRequestId?: string;
  reservedUsd: number;
  settledUsd?: number;
  status: 'reserved' | 'settled' | 'released';
  createdAt: number;
  settledAt?: number;
}

export interface ApprovalGate {
  id: string;
  runId: string;
  nodeId?: string;
  kind: ApprovalGateKind;
  title: string;
  plainSummary: string;
  toolName?: string;
  argsSummary?: string;
  riskLevel?: 'low' | 'medium' | 'high';
  policyVersion: string;
  payloadJson: string;
  payloadSha256: string;
  expiresAt: number;
  status: ApprovalGateStatus;
  invocationId?: string;
  executionResult?: string;
  decidedBy?: ApprovalDecisionBy;
  decidedAt?: number;
}

export interface Artifact {
  id: string;
  runId: string;
  nodeId: string;
  kind: 'doc' | 'qa_report' | 'test_log' | 'build_bundle' | 'screenshot';
  title: string;
  filePath: string;
  sha256: string;
  bytes: number;
  createdAt: number;
}

export interface Checkpoint {
  id: string;
  projectId: string;
  runId?: string;
  label: string;
  gitRef: string;
  commitSha: string;
  manifestSha256: string;
  bundleArtifactId?: string;
  bundleSha256?: string;
  createdBy: 'auto_delivery' | 'user';
  createdAt: number;
}

export interface ActivityEvent {
  seq: number;
  eventId: string;
  projectId: string;
  runId?: string;
  nodeId?: string;
  type: string;
  headline: string;
  plainDetail: string;
  createdAt: number;
}

export interface DirectorProject {
  id: string;
  name: string;
  cwd: string;
  approvalPolicy: ApprovalPolicy;
  budgetLimitUsd: number;
  testCommand: string;
  protectedTestPaths: string[];
  leadAgentId: string;
  lifecycleStatus?: DirectorProjectLifecycle;
  deliveredAt?: number | null;
  archivedAt?: number | null;
  deliverySummary?: string | null;
  mergedCommitSha?: string | null;
  createdAt: number;
  updatedAt: number;
}

export type ProjectMemorySection =
  | 'confirmed_requirements'
  | 'key_decisions'
  | 'current_status'
  | 'known_issues'
  | 'conventions';

export interface ProjectMemoryEntry {
  id: string;
  projectId: string;
  section: ProjectMemorySection;
  title: string;
  content: string;
  source: 'user' | 'main_agent' | 'system';
  active: boolean;
  supersedesId: string | null;
  createdAt: number;
}

export interface L3MemoryGrant {
  projectId: string;
  granted: boolean;
  grantedBy: string | null;
  note: string | null;
  updatedAt: number;
}

export interface CheckpointRollbackPreview {
  checkpointId: string;
  runId: string;
  gitRef: string;
  gitCommit: string;
  targetPath: string;
  isDirty: boolean;
  dirtyFiles: string[];
  changedFilesFromHead: string[];
  willCreateSafetyRef: boolean;
}

export interface CheckpointRollbackResult {
  checkpointId: string;
  restoredRef: string;
  restoredCommit: string;
  safetyRef: string | null;
  safetyStashCreated: boolean;
  detail: DirectorProjectDetail;
}

export interface ModelCapabilityEntry {
  id: string;
  provider: string;
  model: string;
  available: boolean;
  contextWindow: number;
  supportsTools: boolean;
  supportsStreaming: boolean;
  costPer1kTokensUsd: number;
  reason: string;
}

export interface DirectorBackupInfo {
  fileName: string;
  path: string;
  sizeBytes: number;
  createdAt: number;
  integrityOk: boolean;
}

export type AgentCategory = 'meta' | 'lead' | 'design' | 'engineering' | 'qa' | 'research' | 'ops';

export interface AgentPermissionCap {
  canWriteCode: boolean;
  canRunGit: boolean;
  canRunShell: boolean;
  canAccessNetwork: boolean;
  maxRiskTier: 'low' | 'medium' | 'high';
}

export interface AgentContextContractItem {
  key: string;
  label: string;
  required: boolean;
  description: string;
}

export interface AgentManifest {
  id: string;
  version: string;
  name: string;
  category: AgentCategory;
  summary: string;
  systemPrompt: string;
  skills: string[];
  requiredCapabilities: string[];
  contextContract: AgentContextContractItem[];
  permissionCap: AgentPermissionCap;
  createdBy: 'system' | 'agent-builder' | 'user';
  updatedAt: number;
}

export interface SkillCatalogItem {
  id: string;
  name: string;
  description: string;
  source: 'local' | 'authored' | 'external';
  path: string;
  hasScripts: boolean;
  sha256: string;
  license: string;
  securityScanOk: boolean;
  scanFindings: string[];
}

export interface AgentHireCheckResult {
  duplicateCandidates: Array<{ agent: AgentManifest; similarity: number; reason: string }>;
  matchedLocalSkills: SkillCatalogItem[];
  missingCapabilities: string[];
  recommendedCap: AgentPermissionCap;
}

export type ResourceKind = 'doc' | 'template' | 'image' | 'audio' | 'shader' | 'prompt';

export interface ResourceRevision {
  version: string;
  author: string;
  changeNote: string;
  filePath: string;
  sha256: string;
  createdAt: number;
}

export interface ResourceAsset {
  id: string;
  kind: ResourceKind;
  title: string;
  currentVersion: string;
  revisions: ResourceRevision[];
  license: string;
  updatedAt: number;
}

export interface CopiedResourceMeta {
  id: string;
  projectId: string;
  localPath: string;
  sourceAssetId: string;
  sourceName: string;
  sourceVersion: string;
  sourceSha256: string;
  author: string;
  license: string;
  copiedAt: number;
}

export interface StaleImpactReport {
  flowId: string;
  triggerNodeId: string;
  affectedNodeIds: string[];
  affectedFlowIds?: string[];
  estimatedReworkBudgetUsd: number;
  gateId: string;
}

export interface LocalRepoHealth {
  name: string;
  path: string;
  engine: 'node' | 'python' | 'godot' | 'unity' | 'unreal' | 'rust' | 'go' | 'unknown';
  isGitRepo: boolean;
  branch: string | null;
  dirty: boolean;
  dirtyCount: number;
  hasTests: boolean;
  registeredProjectId: string | null;
  lifecycleStatus?: DirectorProjectLifecycle | null;
  health: 'green' | 'yellow' | 'red';
  summary: string;
}

export interface ProjectDeliveryOverview {
  totalFlows: number;
  completedFlows: number;
  totalNodes: number;
  completedNodes: number;
  staleNodes: number;
  totalRuns: number;
  mergedRuns: number;
  totalSpentUsd: number;
  latestCheckpointRef: string | null;
  latestCheckpointCommit: string | null;
  allFlowsCompleted: boolean;
}

export interface ExistingProjectOnboardResult {
  engine: LocalRepoHealth['engine'];
  branch: string | null;
  dirty: boolean;
  dirtyCount: number;
  hasTests: boolean;
  detectedTestCommand: string;
  topEntries: string[];
  memoriesCreated: number;
  createdFlowIds: string[];
  detail: DirectorProjectDetail;
}

export interface DistillProjectSummaryResult {
  asset: ResourceAsset;
  l3Granted: boolean;
  detail: DirectorProjectDetail;
}

export interface DirectorProjectDetail {
  project: DirectorProject;
  flow: FlowGraph;
  flows: FlowGraph[];
  deliveryOverview?: ProjectDeliveryOverview;
  latestRun: Run | null;
  snapshot: RunContextSnapshot | null;
  attempts: TaskAttempt[];
  invocations: ToolInvocation[];
  usageLedger: UsageLedger[];
  gates: ApprovalGate[];
  artifacts: Artifact[];
  checkpoints: Checkpoint[];
  events: ActivityEvent[];
  memories: ProjectMemoryEntry[];
  l3Grant: L3MemoryGrant;
  backups: DirectorBackupInfo[];
  resourceCopies: CopiedResourceMeta[];
}

export interface CreateDirectorProjectInput {
  name: string;
  cwd: string;
  approvalPolicy?: ApprovalPolicy;
  budgetLimitUsd?: number;
  testCommand?: string;
  protectedTestPaths?: string[];
  acceptanceCriteria?: string[];
  nodeTitle?: string;
  nodeSummary?: string;
}

export interface StartDirectorRunInput {
  prompt: string;
  flowId?: string;
  acceptanceCriteria?: string[];
  protectedTestPaths?: string[];
  budgetLimitUsd?: number;
  allowDirtyBaseline?: boolean;
  maxRetriesPerNode?: number;
  modelAdapter?: string;
  estimatedAttemptCostUsd?: number;
}

export interface GenerateFlowInput {
  prompt: string;
  flowId?: string;
  mode?: 'replace' | 'new_flow' | 'split_suite';
  kind?: FlowKind;
}

export interface GenerateFlowResponse {
  flowId: string;
  createdFlowIds?: string[];
  rationale: string;
  source: 'llm' | 'heuristic_fallback';
  detail: DirectorProjectDetail;
}
