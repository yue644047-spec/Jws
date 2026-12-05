import { randomBytes } from 'node:crypto';
import type { Config } from '../config.ts';
import type { Store } from '../store.ts';
import type { AssistantService } from '../assistant/service.ts';
import { createHandlers } from './handlers.ts';
import { MemoryStore } from './memory.ts';
import { Scheduler } from './scheduler.ts';
import { isTerminal, publicTask, WorkStore } from './store.ts';
import type { PendingAction, WorkEvent, WorkInput, WorkTask } from './types.ts';

export class WorkError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export type WorkOverview = {
  roots: (ReturnType<typeof publicTask> & { childCount: number; artifactCount: number; pendingActions: number })[];
  stats: ReturnType<WorkStore['stats']>;
  recentEvents: WorkEvent[];
  running: boolean;
};

const ROOT_BUDGET = { maxTasks: 8, maxTools: 40, maxModelCalls: 8, maxMillis: 300_000 };

/** 协作门面：交办、查看、用户操作都在这里，HTTP 层不直接碰调度器和存储。 */
export class WorkService {
  readonly store: WorkStore;
  readonly memory: MemoryStore;
  readonly scheduler: Scheduler;
  private sources: Store;
  private assistant: AssistantService;
  private timeZone: string;
  private clock: () => number;

  constructor(sources: Store, assistant: AssistantService, cfg: Config, clock: () => number = Date.now) {
    this.sources = sources;
    this.assistant = assistant;
    this.timeZone = cfg.timeZone;
    this.clock = clock;
    this.store = new WorkStore(cfg.dataDir, clock);
    this.memory = new MemoryStore(cfg.dataDir, cfg.timeZone, clock);
    const handlers = createHandlers({
      options: {
        timeZone: cfg.timeZone, quietHours: cfg.quietHours,
        dailyReminderLimit: cfg.dailyReminderLimit, defaultReminderHour: cfg.defaultReminderHour
      },
      tasks: () => this.assistant.state.read().tasks,
      timeZone: cfg.timeZone
    });
    this.scheduler = new Scheduler({
      store: this.store,
      handlers,
      tools: {
        sources, timeZone: cfg.timeZone, memory: this.memory, work: this.store,
        tasks: () => this.assistant.state.read().tasks
      },
      onRootFinished: root => this.rememberOutcome(root),
      clock
    });
  }

  start(): void {
    this.scheduler.start();
  }

  stop(): void {
    this.scheduler.stop();
  }

  async dispose(): Promise<void> { await this.scheduler.dispose(); }

  /** 交办：一条文本，或指定一条已采集来源。 */
  submit(input: { text?: string; itemId?: string }): WorkTask {
    const text = typeof input.text === 'string' ? input.text.trim() : '';
    const itemId = typeof input.itemId === 'string' ? input.itemId.trim() : '';
    if (!text && !itemId) throw new WorkError(400, '请写一句要办的事，或指定一条来源');
    if (text.length > 2000) throw new WorkError(400, '交办内容最长 2000 字');
    const now = this.clock();
    let title: string;
    let inputs: WorkInput[];
    let origin: WorkTask['origin'];
    if (itemId) {
      const item = this.sources.get(itemId);
      if (!item) throw new WorkError(404, '这条来源不存在');
      title = (item.ai?.title || item.title || item.text.split('\n')[0] || '处理来源').slice(0, 40);
      inputs = [{ kind: 'source', itemId }];
      origin = { kind: 'source', ref: itemId, by: 'workbench' };
    } else {
      title = text.replace(/\s+/g, ' ').slice(0, 40);
      inputs = [{ kind: 'assignment', text }];
      origin = { kind: 'assignment', ref: 'workbench', by: 'workbench' };
    }
    const id = randomBytes(12).toString('hex');
    const root: WorkTask = {
      id, rootId: id, parentId: null, role: 'orchestrator', title,
      goal: text || '处理来源并给出下一步', status: 'queued', deps: [], inputs,
      output: null, usage: { tools: 0, modelCalls: 0, tasks: 0, millis: 0 }, budget: { ...ROOT_BUDGET },
      attempts: 0, maxAttempts: 5, lease: null, checkpoint: null, failure: null,
      createdAt: now, updatedAt: now, startedAt: null, finishedAt: null, revision: 1, origin
    };
    this.store.createTask(root);
    this.store.record('assigned', '收到交办：' + title, { taskId: id, rootId: id, data: { input: origin.kind } });
    this.store.prune();
    this.scheduler.wake();
    return root;
  }

  overview(limit = 30): WorkOverview {
    const tasks = this.store.tasks();
    const roots = this.store.roots().slice(-limit).reverse().map(root => {
      const children = tasks.filter(task => task.parentId === root.id);
      return {
        ...publicTask(root),
        childCount: children.length,
        artifactCount: this.store.artifacts(root.id).length,
        pendingActions: this.store.actions(root.id).filter(action => action.status === 'pending').length
      };
    });
    return {
      roots,
      stats: this.store.stats(),
      recentEvents: this.store.events(80),
      running: tasks.some(task => task.status === 'running')
    };
  }

  view(rootId: string): {
    root: ReturnType<typeof publicTask>;
    tasks: ReturnType<typeof publicTask>[];
    events: WorkEvent[];
    artifacts: ReturnType<WorkStore['artifacts']>;
    actions: PendingAction[];
  } {
    const root = this.store.get(rootId);
    if (!root) throw new WorkError(404, '这次协作不存在');
    const tasks = this.store.tasks().filter(task => task.rootId === rootId)
      .sort((a, b) => a.createdAt - b.createdAt).map(publicTask);
    return {
      root: publicTask(root),
      tasks,
      events: this.store.events(400, rootId),
      artifacts: this.store.artifacts(rootId),
      actions: this.store.actions(rootId)
    };
  }

  artifact(id: string): { title: string; content: string } {
    const content = this.store.readArtifact(id);
    if (content === undefined) throw new WorkError(404, '产物不存在或已被清理');
    const artifact = this.store.artifacts().find(value => value.id === id);
    return { title: artifact?.title ?? '产物', content };
  }

  /** 用户操作：取消、重试、确认或拒绝对外动作。 */
  act(rootId: string, input: { action: string; actionId?: string }): { ok: true; status: string } {
    const root = this.store.get(rootId);
    if (!root) throw new WorkError(404, '这次协作不存在');
    switch (input.action) {
      case 'cancel': {
        if (isTerminal(root.status)) throw new WorkError(409, '这次协作已经结束');
        this.scheduler.cancel(rootId);
        return { ok: true, status: 'cancelled' };
      }
      case 'retry': {
        this.scheduler.retry(rootId);
        return { ok: true, status: 'queued' };
      }
      case 'resume': {
        if (root.status !== 'paused') throw new WorkError(409, '只有暂停的协作可以恢复');
        this.scheduler.retry(rootId);
        return { ok: true, status: 'queued' };
      }
      case 'confirm':
      case 'reject': {
        const actionId = typeof input.actionId === 'string' ? input.actionId : '';
        const action = this.store.actions(rootId).find(value => value.id === actionId);
        if (!action) throw new WorkError(404, '这个动作不存在');
        if (action.status !== 'pending') throw new WorkError(409, '这个动作已经处理过了');
        this.store.decideAction(action.id, input.action === 'confirm' ? 'approved' : 'rejected');
        this.store.record('action-decided',
          input.action === 'confirm' ? '你确认了对外动作，需要手动发送：' + action.target
            : '你拒绝了对外动作：' + action.target,
          { taskId: action.taskId, rootId });
        this.scheduler.resumeAfterDecision(action.taskId);
        return { ok: true, status: input.action === 'confirm' ? 'approved' : 'rejected' };
      }
      default:
        throw new WorkError(400, '不支持的操作');
    }
  }

  /** 一条协作结束后写进共同记忆，下次交办能取到背景。 */
  private rememberOutcome(root: WorkTask): void {
    if (root.status !== 'succeeded' && root.status !== 'failed') return;
    const output = root.output;
    const subject = root.title.slice(0, 60);
    const lines = [
      '结论：' + (output?.summary ?? root.failure?.message ?? '未完成'),
      ...(output?.nextSteps.length ? ['下一步：' + output.nextSteps.slice(0, 3).join('；')] : [])
    ];
    const findings = output?.findings ?? [];
    const tags = [...new Set([
      ...findings.map(finding => finding.person).filter((value): value is string => Boolean(value)),
      ...findings.map(finding => finding.project).filter((value): value is string => Boolean(value))
    ])].slice(0, 6);
    try {
      this.memory.remember({
        kind: 'fact', subject, text: lines.join('\n'), tags,
        refs: [{ taskId: root.id, at: root.finishedAt ?? this.clock() }]
      });
    } catch {
      // 记忆写入失败不影响已经完成的协作。
    }
  }
}
