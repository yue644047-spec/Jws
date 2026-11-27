import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { atomicWrite } from '../atomic.ts';
import type {
  Artifact, ArtifactKind, PendingAction, RuntimeState, WorkEvent, WorkTask, WorkStatus
} from './types.ts';

const ID = /^[a-f0-9]{24}$/;
const MAX_EVENTS = 2000;
const MAX_ROOTS = 300;

export class WorkStateError extends Error {}

export function newId(): string {
  return randomBytes(12).toString('hex');
}

/** 权威状态全量原子写；journal 只追加，用于回放和排障，恢复不依赖它。 */
export class WorkStore {
  private root: string;
  private file: string;
  private journal: string;
  private state: RuntimeState;
  private clock: () => number;

  constructor(dataDir: string, clock: () => number = Date.now) {
    this.clock = clock;
    this.root = join(dataDir, 'runtime');
    mkdirSync(join(this.root, 'artifacts'), { recursive: true });
    this.file = join(this.root, 'state.json');
    this.journal = join(this.root, 'journal.jsonl');
    this.state = this.load();
    this.recover();
  }

  private load(): RuntimeState {
    if (!existsSync(this.file)) {
      return { version: 1, tasks: [], artifacts: [], actions: [], events: [], seq: 0 };
    }
    const text = readFileSync(this.file, 'utf8');
    let value: RuntimeState;
    try {
      value = JSON.parse(text) as RuntimeState;
    } catch {
      throw new WorkStateError('协作状态文件不是有效 JSON，原文件已保留');
    }
    if (value.version !== 1 || !Array.isArray(value.tasks) || !Array.isArray(value.artifacts) ||
        !Array.isArray(value.actions) || !Array.isArray(value.events) || !Number.isInteger(value.seq)) {
      throw new WorkStateError('协作状态文件结构不正确，原文件已保留');
    }
    for (const task of value.tasks) {
      if (!ID.test(task.id) || !ID.test(task.rootId) || (task.parentId !== null && !ID.test(task.parentId))) {
        throw new WorkStateError('协作状态文件包含无效任务标识');
      }
      if (!Array.isArray(task.deps) || !Array.isArray(task.inputs) || typeof task.revision !== 'number') {
        throw new WorkStateError('协作状态文件包含不完整任务');
      }
    }
    return value;
  }

  private persist(): void {
    this.state.events = this.state.events.slice(-MAX_EVENTS);
    atomicWrite(this.file, JSON.stringify(this.state) + '\n');
  }

  private appendJournal(event: WorkEvent): void {
    try {
      if (existsSync(this.journal) && statSync(this.journal).size > 4 * 1024 * 1024) {
        renameSync(this.journal, this.journal + '.1');
      }
      appendFileSync(this.journal, JSON.stringify(event) + '\n');
    } catch {
      // 事件写盘失败不影响权威状态；下一次变更会继续尝试。
    }
  }

  /** 读取状态用于展示，返回副本，调用方不能直接改内部对象。 */
  read(): RuntimeState {
    return structuredClone(this.state);
  }

  get(id: string): WorkTask | undefined {
    const task = this.state.tasks.find(value => value.id === id);
    return task ? structuredClone(task) : undefined;
  }

  tasks(): WorkTask[] {
    return structuredClone(this.state.tasks);
  }

  roots(): WorkTask[] {
    return structuredClone(this.state.tasks.filter(task => task.parentId === null));
  }

  children(id: string): WorkTask[] {
    return structuredClone(this.state.tasks.filter(task => task.parentId === id));
  }

  artifacts(rootId?: string): Artifact[] {
    const list = rootId ? this.state.artifacts.filter(value => value.rootId === rootId) : this.state.artifacts;
    return structuredClone(list);
  }

  actions(rootId?: string): PendingAction[] {
    const list = rootId ? this.state.actions.filter(value => value.rootId === rootId) : this.state.actions;
    return structuredClone(list);
  }

  events(limit = 200, rootId?: string): WorkEvent[] {
    const list = rootId ? this.state.events.filter(value => value.rootId === rootId) : this.state.events;
    return structuredClone(list.slice(-limit));
  }

  /** 状态迁移统一入口：先写权威状态，再追加事件。失败时内存与磁盘一起回滚。 */
  change<T>(update: (state: RuntimeState) => T): T {
    const previous = this.state;
    const previousSeq = previous.seq;
    const next = structuredClone(this.state);
    const result = update(next);
    this.state = next;
    try {
      this.persist();
    } catch (error) {
      this.state = previous;
      throw error;
    }
    for (const event of next.events) if (event.seq > previousSeq) this.appendJournal(event);
    return result;
  }

  /** 记录一条事件，同时写进状态和只追加的 journal。 */
  record(type: string, message: string, options: { taskId?: string | null; rootId?: string | null; data?: Record<string, unknown> } = {}): WorkEvent {
    return this.change(state => {
      const event: WorkEvent = {
        seq: ++state.seq,
        at: this.clock(),
        taskId: options.taskId ?? null,
        rootId: options.rootId ?? null,
        type,
        message
      };
      if (options.data) event.data = options.data;
      state.events.push(event);
      return event;
    });
  }

  createTask(task: WorkTask): WorkTask {
    return this.change(state => {
      state.tasks.push(task);
      return structuredClone(task);
    });
  }

  update<T>(id: string, update: (task: WorkTask, state: RuntimeState) => T): T {
    return this.change(state => {
      const task = state.tasks.find(value => value.id === id);
      if (!task) throw new WorkStateError('任务不存在');
      const result = update(task, state);
      task.revision++;
      task.updatedAt = this.clock();
      return result;
    });
  }

  writeArtifact(input: {
    rootId: string; taskId: string; name: string; title: string; kind: ArtifactKind; content: string;
  }): Artifact {
    if (!ID.test(input.rootId) || !ID.test(input.taskId) || !/^[a-z0-9][a-z0-9-]{0,60}\.md$/.test(input.name)) {
      throw new WorkStateError('产物标识或文件名不正确');
    }
    const directory = join(this.root, 'artifacts', input.rootId);
    mkdirSync(directory, { recursive: true });
    // 同一任务重跑时覆盖自己的同名产物，避免重试产生重复文件。
    const existing = this.state.artifacts.find(value => value.taskId === input.taskId && value.name === input.name);
    const id = existing?.id ?? newId();
    atomicWrite(join(directory, id + '-' + input.name), input.content);
    const artifact: Artifact = {
      id, rootId: input.rootId, taskId: input.taskId, name: input.name, kind: input.kind,
      title: input.title, bytes: Buffer.byteLength(input.content), createdAt: existing?.createdAt ?? this.clock()
    };
    this.change(state => {
      const index = state.artifacts.findIndex(value => value.id === id);
      if (index >= 0) state.artifacts[index] = artifact;
      else state.artifacts.push(artifact);
    });
    return structuredClone(artifact);
  }

  readArtifact(id: string): string | undefined {
    if (!ID.test(id)) return undefined;
    const artifact = this.state.artifacts.find(value => value.id === id);
    if (!artifact) return undefined;
    const file = join(this.root, 'artifacts', artifact.rootId, id + '-' + artifact.name);
    return existsSync(file) ? readFileSync(file, 'utf8') : undefined;
  }

  addAction(action: PendingAction): PendingAction {
    this.change(state => { state.actions.push(action); });
    return structuredClone(action);
  }

  decideAction(id: string, status: 'approved' | 'rejected'): PendingAction | undefined {
    return this.change(state => {
      const action = state.actions.find(value => value.id === id);
      if (!action) return undefined;
      action.status = status;
      action.decidedAt = this.clock();
      return structuredClone(action);
    });
  }

  /** 重启恢复：运行中的任务重新排队，租约清空；已经开始的工具调用先进入待核对。 */
  private recover(): void {
    const now = this.clock();
    const interrupted = this.state.tasks.filter(task => task.status === 'running' || task.status === 'verifying');
    if (!interrupted.length) return;
    this.change(state => {
      for (const task of state.tasks) {
        if (task.status !== 'running' && task.status !== 'verifying') continue;
        const toolStarted = Boolean(task.checkpoint?.toolStarted);
        task.status = toolStarted ? 'verifying' : 'queued';
        task.lease = null;
        task.attempts = Math.max(0, task.attempts - 1);
        task.checkpoint = { ...(task.checkpoint ?? {}), recoveredAt: now };
        task.updatedAt = now;
        task.revision++;
        state.events.push({
          seq: ++state.seq, at: now, taskId: task.id, rootId: task.rootId, type: 'recovered',
          message: toolStarted ? '服务重启时工具调用结果不明，转入待核对' : '服务重启，任务重新排队',
          data: { status: task.status }
        });
      }
    });
  }

  /** 已完成的旧任务分组清理，避免状态文件无限增长；运行中的任务一律保留。 */
  prune(keepRoots = MAX_ROOTS): void {
    const roots = this.state.tasks.filter(task => task.parentId === null)
      .sort((a, b) => b.createdAt - a.createdAt);
    if (roots.length <= keepRoots) return;
    const removed = new Set<string>();
    for (const root of roots.slice(keepRoots)) {
      if (!['succeeded', 'failed', 'cancelled'].includes(root.status)) continue;
      removed.add(root.id);
      for (const task of this.state.tasks) if (task.rootId === root.id) removed.add(task.id);
    }
    if (!removed.size) return;
    this.change(state => {
      state.tasks = state.tasks.filter(task => !removed.has(task.id));
      state.actions = state.actions.filter(action => !removed.has(action.rootId));
      state.events = state.events.filter(event => !event.rootId || !removed.has(event.rootId));
      state.artifacts = state.artifacts.filter(artifact => !removed.has(artifact.rootId));
    });
    for (const rootId of removed) {
      if (!ID.test(rootId)) continue;
      try { rmSync(join(this.root, 'artifacts', rootId), { recursive: true, force: true }); } catch { /* 文件可稍后手工清理 */ }
    }
  }

  /** 统计用于工作台顶部：活跃根任务、等待确认、已完成、产物数量。 */
  stats(now = this.clock()): { active: number; waitingConfirm: number; finished: number; artifacts: number } {
    const roots = this.state.tasks.filter(task => task.parentId === null);
    return {
      active: roots.filter(task => ['queued', 'running', 'waiting', 'waiting_confirm', 'paused', 'verifying'].includes(task.status)).length,
      waitingConfirm: this.state.actions.filter(action => action.status === 'pending').length,
      finished: roots.filter(task => task.status === 'succeeded').length,
      artifacts: this.state.artifacts.length
    };
  }

  artifactNames(rootId: string): string[] {
    if (!ID.test(rootId)) return [];
    try { return readdirSync(join(this.root, 'artifacts', rootId)); } catch { return []; }
  }
}

/** 供 HTTP 层使用的状态展示剥离，避免把租约等内部字段暴露给页面。 */
export function publicTask(task: WorkTask): Omit<WorkTask, 'lease'> {
  const { lease: _, ...rest } = task;
  return rest;
}

export function isTerminal(status: WorkStatus): boolean {
  return status === 'succeeded' || status === 'failed' || status === 'cancelled';
}
