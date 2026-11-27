/** 协作运行时的公共类型。任务、产物、事件和待确认动作都持久化在 data/runtime。 */

export type RoleId = 'orchestrator' | 'work' | 'memory' | 'schedule' | 'execute';

/** 任务状态与方案第 4 节一致：成功必须对应产物或验证依据。 */
export type WorkStatus =
  | 'queued' | 'running' | 'waiting' | 'waiting_confirm'
  | 'paused' | 'verifying' | 'succeeded' | 'failed' | 'cancelled';

/** 来源引用必须能回查：原文条目、原句、时间，以及采到的是全文还是片段。 */
export type SourceRef = {
  itemId: string;
  title: string;
  quote: string;
  at: number;
  coverage: 'full' | 'fragment';
};

export type Finding = {
  title: string;
  kind: 'commitment' | 'request' | 'meeting' | 'pickup' | 'todo';
  person: string | null;
  project: string | null;
  dueAt: number | null;
  duePrecision: 'minute' | 'day' | 'none';
  confidence: 'rule' | 'suggestion';
  quote: string;
};

export type Material = {
  ref: { kind: 'item' | 'memory' | 'task'; id: string };
  title: string;
  excerpt: string;
  reason: string;
  at: number;
};

export type ScheduleFinding = {
  conflicts: { a: string; b: string; reason: string }[];
  load: { today: number; week: number; overdue: number };
  suggestion: string;
  reminderLevel: 'normal' | 'high';
  existingTasks: { id: string; title: string; dueAt: number | null; status: string }[];
};

export type TaskOutput = {
  summary: string;
  findings: Finding[];
  materials: Material[];
  schedule: ScheduleFinding | null;
  artifacts: string[];
  pendingActions: string[];
  nextSteps: string[];
  coverage: 'full' | 'partial';
  evidence: SourceRef[];
};

export type WorkUsage = { tools: number; modelCalls: number; tasks: number; millis: number };
export type WorkBudget = { maxTasks: number; maxTools: number; maxModelCalls: number; maxMillis: number };

export type WorkTask = {
  id: string;
  rootId: string;
  parentId: string | null;
  role: RoleId;
  title: string;
  goal: string;
  status: WorkStatus;
  deps: string[];
  inputs: WorkInput[];
  output: TaskOutput | null;
  usage: WorkUsage;
  budget: WorkBudget;
  attempts: number;
  maxAttempts: number;
  lease: { owner: string; expiresAt: number } | null;
  checkpoint: Record<string, unknown> | null;
  failure: { code: string; message: string; at: number } | null;
  createdAt: number;
  updatedAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  revision: number;
  origin: { kind: 'assignment' | 'source' | 'agent'; ref: string; by: string };
};

export type WorkInput =
  | { kind: 'assignment'; text: string }
  | { kind: 'source'; itemId: string }
  | { kind: 'task-output'; taskId: string };

export type ArtifactKind = 'draft' | 'checklist' | 'brief' | 'note';

export type Artifact = {
  id: string;
  rootId: string;
  taskId: string;
  name: string;
  kind: ArtifactKind;
  title: string;
  bytes: number;
  createdAt: number;
};

export type PendingAction = {
  id: string;
  rootId: string;
  taskId: string;
  kind: 'send-message' | 'external';
  target: string;
  content: string;
  risk: 'high';
  status: 'pending' | 'approved' | 'rejected';
  createdAt: number;
  decidedAt: number | null;
  note: string;
};

export type WorkEvent = {
  seq: number;
  at: number;
  taskId: string | null;
  rootId: string | null;
  type: string;
  message: string;
  data?: Record<string, unknown>;
};

export type RuntimeState = {
  version: 1;
  tasks: WorkTask[];
  artifacts: Artifact[];
  actions: PendingAction[];
  events: WorkEvent[];
  seq: number;
};

/** 处理器返回的结果决定任务去往哪个状态；调度器负责落盘和事件。 */
export type HandlerResult =
  | { type: 'done'; output: TaskOutput; message?: string }
  | { type: 'wait'; message: string; checkpoint?: Record<string, unknown> }
  | { type: 'confirm'; output: TaskOutput; message: string; checkpoint?: Record<string, unknown> }
  | { type: 'fail'; code: string; message: string };

export type HandlerContext = {
  now: number;
  /** 只读工具调用已经过网关鉴权，记录到任务用量。 */
  tools: ToolGateway;
  role: RoleId;
  task: WorkTask;
  children: WorkTask[];
  /** task.deps 指向的任务，按依赖顺序；读取前序结论只能用它。 */
  depTasks: WorkTask[];
  root: WorkTask;
  /** 调度器提供的创建入口：只落任务，执行由调度循环统一推进。 */
  createTask: (input: CreateTaskInput) => WorkTask;
};

export type Handler = (context: HandlerContext) => Promise<HandlerResult>;

export type RoleDefinition = {
  id: RoleId;
  name: string;
  responsibility: string;
  tools: string[];
  reads: string[];
  output: string;
  budget: WorkBudget;
};

export type ToolDefinition = {
  name: string;
  description: string;
  /** read 只读；write-local 只写本地产物；external 对外动作，必须先确认。 */
  access: 'read' | 'write-local' | 'external';
  roles: RoleId[];
};

export type ToolGateway = {
  call<T>(name: string, args: Record<string, unknown>): Promise<T>;
  used: number;
};

export type CreateTaskInput = {
  rootId?: string;
  parentId?: string | null;
  role: RoleId;
  title: string;
  goal: string;
  deps?: string[];
  inputs?: WorkInput[];
  origin: WorkTask['origin'];
  budget?: Partial<WorkBudget>;
};
