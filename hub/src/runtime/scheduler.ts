import { Operations } from '../lifecycle.ts';
import { ROLES } from './agents.ts';
import { isTerminal, newId, WorkStore } from './store.ts';
import { ToolGatewayImpl } from './tools.ts';
import type { ToolDeps } from './tools.ts';
import type {
  CreateTaskInput, Handler, HandlerContext, HandlerResult, RoleId, WorkTask
} from './types.ts';

export class BudgetExceeded extends Error {
  constructor(message: string) { super(message); }
}

export type SchedulerDeps = {
  store: WorkStore;
  handlers: Record<RoleId, Handler>;
  tools: ToolDeps;
  onRootFinished?: (root: WorkTask) => void;
  concurrency?: number;
  clock?: () => number;
  leaseMs?: number;
};

const RETRYABLE_STATUS = new Set(['queued', 'waiting']);
const WAITING_ON_CHILD = new Set(['queued', 'running', 'waiting', 'paused', 'verifying']);

/**
 * 单进程调度器：管依赖、并发、租约和恢复。
 * 处理器只返回结果，状态迁移、事件和重试全部在这里，页面看到的就是这一份状态。
 */
export class Scheduler {
  private operations = new Operations();
  private store: WorkStore;
  private handlers: Record<RoleId, Handler>;
  private tools: ToolDeps;
  private onRootFinished?: (root: WorkTask) => void;
  private concurrency: number;
  private clock: () => number;
  private leaseMs: number;
  private owner = newId();
  private running = new Set<string>();
  private pumping = false;
  private again = false;
  private stopped = false;
  private wakeTimer?: ReturnType<typeof setTimeout>;
  private idleResolvers: (() => void)[] = [];

  constructor(deps: SchedulerDeps) {
    this.store = deps.store;
    this.handlers = deps.handlers;
    this.tools = deps.tools;
    this.onRootFinished = deps.onRootFinished;
    this.concurrency = Math.max(1, deps.concurrency ?? 2);
    this.clock = deps.clock ?? Date.now;
    this.leaseMs = deps.leaseMs ?? 90_000;
  }

  start(): void {
    this.stopped = false;
    this.wake();
  }

  stop(): void {
    this.stopped = true;
    if (this.wakeTimer) clearTimeout(this.wakeTimer);
    this.wakeTimer = undefined;
    for (const resolve of this.idleResolvers.splice(0)) resolve();
  }

  async dispose(): Promise<void> { this.stop(); await this.operations.idle(); }

  /** 新任务、用户操作和子任务结束都通过它推进。重复调用安全。 */
  wake(): void {
    if (this.stopped) return;
    if (this.pumping) { this.again = true; return; }
    void this.operations.track(this.pump()).catch(() => {
      this.store.record('scheduler-error', '调度循环中断，未完成的任务留在磁盘，重启后可恢复');
    });
  }

  /** 测试和演示用：等到没有排队或运行中的任务（等待确认的任务不算忙）。 */
  waitForIdle(timeoutMs = 8000): Promise<void> {
    const busy = this.store.tasks().some(task => task.status === 'queued' || task.status === 'running');
    if (!busy && !this.pumping) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('等待协作完成超时')), timeoutMs);
      timer.unref?.();
      this.idleResolvers.push(() => { clearTimeout(timer); resolve(); });
      this.wake();
    });
  }

  cancel(rootId: string, reason = '你取消了这次协作'): void {
    const now = this.clock();
    for (const task of this.store.tasks().filter(value => value.rootId === rootId && !isTerminal(value.status))) {
      this.store.update(task.id, value => {
        value.status = 'cancelled';
        value.finishedAt = now;
        value.lease = null;
      });
      this.store.record('cancelled', reason, { taskId: task.id, rootId });
    }
  }

  retry(rootId: string): void {
    const failed = this.store.tasks().filter(task => task.rootId === rootId &&
      (task.status === 'failed' || task.status === 'cancelled' || task.status === 'paused'));
    if (!failed.length) return;
    for (const task of failed) {
      this.store.update(task.id, value => {
        value.status = 'queued';
        value.failure = null;
        value.attempts = 0;
        value.finishedAt = null;
        value.lease = null;
        value.startedAt = null;
        value.checkpoint = null;
      });
      this.store.record('retry', '重新排队：' + ROLES[task.role].name + ' · ' + task.title, { taskId: task.id, rootId });
    }
    this.wake();
  }

  /** 用户确认或拒绝动作后，让执行任务和根任务重新核对。 */
  resumeAfterDecision(taskId: string): void {
    const task = this.store.get(taskId);
    if (!task) return;
    for (const id of [task.id, task.rootId]) {
      const current = this.store.get(id);
      if (!current || (current.status !== 'waiting_confirm' && current.status !== 'paused')) continue;
      this.store.update(id, value => {
        value.status = 'queued';
        value.checkpoint = { ...(value.checkpoint ?? {}), nextAttemptAt: 0 };
      });
      this.store.record('resumed', '用户已处理待确认动作，继续协作', { taskId: id, rootId: task.rootId });
    }
    this.wake();
  }

  private async pump(): Promise<void> {
    if (this.pumping) { this.again = true; return; }
    this.pumping = true;
    try {
      do {
        this.again = false;
        if (this.stopped) break;
        const revived = this.reviveWaiting();
        const propagated = this.propagateFailures();
        const ready = this.readyTasks();
        const slots = this.concurrency - this.running.size;
        const batch = ready.slice(0, Math.max(0, slots));
        if (batch.length) {
          for (const task of batch) this.running.add(task.id);
          await Promise.all(batch.map(task => this.execute(task.id)
            .finally(() => { this.running.delete(task.id); })));
          this.again = true;
        }
        // 唤醒和失败传播也算状态变化，需要再跑一轮才能把根任务推进到汇总。
        if (revived || propagated) this.again = true;
      } while (this.again && !this.stopped);
    } finally {
      this.pumping = false;
      this.armWakeTimer();
      this.notifyIdle();
    }
  }

  /** 失败重试有短暂退避，用一个定时器在最近的重试时间唤醒，避免空转。 */
  private armWakeTimer(): void {
    if (this.stopped) return;
    if (this.wakeTimer) { clearTimeout(this.wakeTimer); this.wakeTimer = undefined; }
    const now = this.clock();
    let earliest = Number.POSITIVE_INFINITY;
    for (const task of this.store.tasks()) {
      if (task.status !== 'queued') continue;
      const at = typeof task.checkpoint?.nextAttemptAt === 'number' ? task.checkpoint.nextAttemptAt : 0;
      if (at > now) earliest = Math.min(earliest, at);
    }
    if (!Number.isFinite(earliest)) return;
    this.wakeTimer = setTimeout(() => {
      this.wakeTimer = undefined;
      this.wake();
    }, Math.min(60_000, Math.max(20, earliest - now)));
    this.wakeTimer.unref?.();
  }

  private notifyIdle(): void {
    if (this.store.tasks().some(task => task.status === 'queued' || task.status === 'running')) return;
    const resolvers = this.idleResolvers;
    this.idleResolvers = [];
    for (const resolve of resolvers) resolve();
  }

  /** 等待中的任务在依赖和子任务都结束后重新排队；根任务靠这个回到汇总步骤。 */
  private reviveWaiting(): boolean {
    let changed = false;
    for (const task of this.store.tasks()) {
      if (task.status !== 'waiting') continue;
      const deps = task.deps.map(id => this.store.get(id)).filter((value): value is WorkTask => Boolean(value));
      if (deps.some(dep => dep.status !== 'succeeded')) continue;
      const children = this.store.children(task.id);
      if (children.some(child => WAITING_ON_CHILD.has(child.status))) continue;
      this.store.update(task.id, value => {
        value.status = 'queued';
        value.checkpoint = { ...(value.checkpoint ?? {}), resumedAt: this.clock() };
      });
      this.store.record('resumed', '前序步骤已结束，重新评估', { taskId: task.id, rootId: task.rootId });
      changed = true;
    }
    return changed;
  }

  /** 依赖失败的任务不再空等，失败原因写清楚，便于页面定位卡点。 */
  private propagateFailures(): boolean {
    let changed = false;
    for (const task of this.store.tasks()) {
      if (!RETRYABLE_STATUS.has(task.status)) continue;
      const deps = task.deps.map(id => this.store.get(id)).filter((value): value is WorkTask => Boolean(value));
      const blocked = deps.find(dep => dep.status === 'failed' || dep.status === 'cancelled');
      if (!blocked) continue;
      this.store.update(task.id, value => {
        value.status = 'failed';
        value.failure = { code: 'dependency', message: '依赖「' + ROLES[blocked.role].name + '」没有完成', at: this.clock() };
      });
      this.store.record('failed', '依赖未完成：' + ROLES[blocked.role].name, { taskId: task.id, rootId: task.rootId });
      changed = true;
    }
    return changed;
  }

  private readyTasks(): WorkTask[] {
    const now = this.clock();
    return this.store.tasks().filter(task => {
      if (task.status !== 'queued' || this.running.has(task.id)) return false;
      const root = task.rootId === task.id ? task : this.store.get(task.rootId);
      if (!root || root.status === 'cancelled' || root.status === 'paused') return false;
      const deps = task.deps.map(id => this.store.get(id)).filter((value): value is WorkTask => Boolean(value));
      if (deps.some(dep => dep.status !== 'succeeded')) return false;
      const retryAt = typeof task.checkpoint?.nextAttemptAt === 'number' ? task.checkpoint.nextAttemptAt : 0;
      return retryAt <= now;
    }).sort((a, b) => a.createdAt - b.createdAt);
  }

  private async execute(id: string): Promise<void> {
    const task = this.store.get(id);
    if (!task || task.status !== 'queued') return;
    const root = task.rootId === task.id ? task : this.store.get(task.rootId);
    if (!root || root.status === 'cancelled' || root.status === 'paused') return;
    if (task.attempts >= task.maxAttempts) {
      this.fail(task, 'attempts', '多次尝试仍未完成，保留检查点供你处理');
      return;
    }
    const startedAt = this.clock();
    this.store.update(id, value => {
      value.status = 'running';
      value.startedAt ??= startedAt;
      value.attempts++;
      value.lease = { owner: this.owner, expiresAt: startedAt + this.leaseMs };
    });
    this.store.record('start', ROLES[task.role].name + '开始：' + task.title, { taskId: id, rootId: task.rootId });

    const gateway = new ToolGatewayImpl(task.role, task, this.tools, (type, message, data) => {
      this.store.record(type, message, { taskId: id, rootId: task.rootId, data });
    });
    const depTasks = task.deps.map(depId => this.store.get(depId))
      .filter((value): value is WorkTask => Boolean(value));
    let result: HandlerResult;
    try {
      const context: HandlerContext = {
        now: this.clock(),
        tools: gateway,
        role: task.role,
        task,
        children: this.store.children(id),
        depTasks,
        root,
        createTask: input => this.createTask(task.rootId, input)
      };
      result = await withTimeout(this.operations.track(Promise.resolve(this.handlers[task.role](context))), task.budget.maxMillis);
    } catch (error) {
      const latest = this.store.get(id);
      if (latest?.status === 'cancelled') { this.releaseLease(id); return; }
      const message = error instanceof Error ? error.message : '处理器异常';
      if (error instanceof BudgetExceeded) {
        this.store.update(id, value => {
          value.status = 'paused';
          value.lease = null;
          value.checkpoint = { ...(value.checkpoint ?? {}), pauseReason: message };
        });
        this.store.record('paused', '额度不足，已暂停：' + message, { taskId: id, rootId: task.rootId });
        return;
      }
      this.failOrRetry(task, 'handler', message, startedAt, gateway.used);
      return;
    }
    this.applyResult(task, result, startedAt, gateway.used);
  }

  private applyResult(task: WorkTask, result: HandlerResult, startedAt: number, toolsUsed: number): void {
    const now = this.clock();
    const latest = this.store.get(task.id);
    if (!latest || latest.status === 'cancelled') { this.releaseLease(task.id); return; }
    const millis = now - startedAt;
    if (result.type === 'done') {
      this.store.update(task.id, value => {
        value.status = 'succeeded';
        value.output = result.output;
        value.finishedAt = now;
        value.lease = null;
        value.failure = null;
        value.usage.tools += toolsUsed;
        value.usage.millis += millis;
      });
      this.store.record('succeeded', result.message ?? '步骤完成', { taskId: task.id, rootId: task.rootId });
      this.finishRootIfNeeded(task.rootId);
      return;
    }
    if (result.type === 'confirm') {
      this.store.update(task.id, value => {
        value.status = 'waiting_confirm';
        value.output = result.output;
        value.lease = null;
        value.failure = null;
        value.checkpoint = result.checkpoint ?? value.checkpoint;
        value.usage.tools += toolsUsed;
        value.usage.millis += millis;
      });
      this.store.record('waiting-confirm', result.message, { taskId: task.id, rootId: task.rootId });
      return;
    }
    if (result.type === 'wait') {
      this.store.update(task.id, value => {
        value.status = 'waiting';
        value.lease = null;
        value.checkpoint = { ...(value.checkpoint ?? {}), ...(result.checkpoint ?? {}), nextAttemptAt: 0 };
        value.usage.tools += toolsUsed;
        value.usage.millis += millis;
      });
      this.store.record('waiting', result.message, { taskId: task.id, rootId: task.rootId });
      return;
    }
    // 处理器明确报告的失败是确定性的，不再原样重试；异常才走退避重试。
    this.fail(task, result.code, result.message, toolsUsed, millis);
  }

  private failOrRetry(task: WorkTask, code: string, message: string, startedAt: number, toolsUsed: number): void {
    const now = this.clock();
    const latest = this.store.get(task.id);
    if (!latest || latest.status === 'cancelled') { this.releaseLease(task.id); return; }
    const millis = now - startedAt;
    if (latest.attempts < latest.maxAttempts) {
      this.store.update(task.id, value => {
        value.status = 'queued';
        value.lease = null;
        value.failure = { code, message, at: now };
        value.checkpoint = { ...(value.checkpoint ?? {}), nextAttemptAt: now + 50 * value.attempts };
        value.usage.tools += toolsUsed;
        value.usage.millis += millis;
      });
      this.store.record('retry-scheduled', '步骤异常，稍后重试：' + message, { taskId: task.id, rootId: task.rootId });
      return;
    }
    this.fail(task, code, message, toolsUsed, millis);
  }

  private fail(task: WorkTask, code: string, message: string, toolsUsed = 0, millis = 0): void {
    const now = this.clock();
    const latest = this.store.get(task.id);
    if (!latest || latest.status === 'cancelled') { this.releaseLease(task.id); return; }
    this.store.update(task.id, value => {
      value.status = 'failed';
      value.lease = null;
      value.failure = { code, message, at: now };
      value.finishedAt = now;
      value.usage.tools += toolsUsed;
      value.usage.millis += millis;
    });
    this.store.record('failed', message, { taskId: task.id, rootId: task.rootId });
    this.finishRootIfNeeded(task.rootId);
  }

  private releaseLease(id: string): void {
    const task = this.store.get(id);
    if (!task || !task.lease) return;
    this.store.update(id, value => { value.lease = null; });
  }

  private createTask(rootId: string, input: CreateTaskInput): WorkTask {
    const now = this.clock();
    const root = this.store.get(rootId);
    if (!root) throw new Error('根任务不存在');
    if (root.status === 'cancelled') throw new Error('协作已取消');
    const role = ROLES[input.role];
    if (!role) throw new Error('未知角色');
    const created = root.usage.tasks;
    if (created >= root.budget.maxTasks) {
      throw new BudgetExceeded('最多允许 ' + root.budget.maxTasks + ' 个子任务');
    }
    const id = newId();
    const task: WorkTask = {
      id, rootId, parentId: input.parentId ?? null, role: input.role,
      title: input.title, goal: input.goal, status: 'queued', deps: input.deps ?? [],
      inputs: input.inputs ?? [], output: null,
      usage: { tools: 0, modelCalls: 0, tasks: 0, millis: 0 },
      budget: { ...role.budget, ...(input.budget ?? {}) },
      attempts: 0, maxAttempts: 5, lease: null, checkpoint: null, failure: null,
      createdAt: now, updatedAt: now, startedAt: null, finishedAt: null, revision: 1,
      origin: input.origin
    };
    this.store.change(state => {
      state.tasks.push(task);
      const rootTask = state.tasks.find(value => value.id === rootId);
      if (rootTask) rootTask.usage.tasks++;
    });
    this.store.record('task-created', '分派给' + role.name + '：' + input.title, { taskId: id, rootId });
    return task;
  }

  private finishRootIfNeeded(rootId: string): void {
    const root = this.store.get(rootId);
    if (!root || root.id !== rootId || !isTerminal(root.status)) return;
    try { this.onRootFinished?.(root); } catch { /* 记忆写入失败不影响任务结果 */ }
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('步骤执行超过 ' + Math.round(ms / 1000) + ' 秒，已停下')),
      Math.max(1000, ms));
    timer.unref?.();
    promise.then(
      value => { clearTimeout(timer); resolve(value); },
      error => { clearTimeout(timer); reject(error); }
    );
  });
}
