import { randomUUID } from 'node:crypto';
import { existsSync, watch } from 'node:fs';
import type { FSWatcher } from 'node:fs';
import { resolve } from 'node:path';
import { collectWorkspaceDiff } from './git.ts';
import type { GitBaseline, HmrEvent, WorkspaceDiff } from './types.ts';

const IGNORED_SEGMENTS = [
  '.git',
  'node_modules',
  'dist',
  'lib',
  'artifacts',
  '_legacy_archive',
  'data',
  'hub/data',
  'hub\\data',
  '.screenshots',
];

function isIgnoredPath(rel: string): boolean {
  const norm = rel.replace(/\\/gu, '/');
  return IGNORED_SEGMENTS.some(seg => {
    const s = seg.replace(/\\/gu, '/');
    return norm === s || norm.startsWith(s + '/') || norm.includes('/' + s + '/');
  });
}

export type LiveBroadcastListener = (event: string, payload: unknown) => void;

/** 单个工作区的监听状态。多个项目并行时各自独立，互不顶替。 */
interface WatchedWorkspace {
  cwd: string;
  watcher: FSWatcher | null;
  debounceTimer: NodeJS.Timeout | null;
  diffAbort: AbortController | null;
  /**
   * 该工作区对应的任务基线。
   * 文件监听触发的 Diff 广播必须带上它，否则前端无法区分「任务前就脏的文件」和「本轮改的文件」。
   */
  baselineProvider: (() => GitBaseline | null) | null;
}

export class LiveWorkspaceMonitor {
  private readonly listeners = new Set<LiveBroadcastListener>();
  private readonly hmrHistory: HmrEvent[] = [];
  /** 按目录并存监听：两个项目同时打开时，各自的基线与防抖互不干扰。 */
  private readonly workspaces = new Map<string, WatchedWorkspace>();

  subscribe(listener: LiveBroadcastListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  emit(event: string, payload: unknown): void {
    for (const listener of this.listeners) {
      try {
        listener(event, payload);
      } catch { /* keep notifying other subscribers */ }
    }
  }

  getHmrHistory(): HmrEvent[] {
    return [...this.hmrHistory];
  }

  /** 当前正在监听的工作区目录（已 resolve 的绝对路径）。 */
  listWatched(): string[] {
    return [...this.workspaces.keys()];
  }

  recordHmr(input: Omit<HmrEvent, 'id' | 'timestamp'> & { id?: string; timestamp?: number }): HmrEvent {
    const now = input.timestamp ?? Date.now();
    const head = this.hmrHistory[0];
    if (input.kind === 'file-change' && head && head.kind === 'file-change' && head.summary === input.summary && now - head.timestamp < 500) {
      return head;
    }
    const entry: HmrEvent = {
      id: input.id ?? randomUUID(),
      timestamp: now,
      kind: input.kind,
      summary: input.summary,
      modules: input.modules.slice(0, 24),
      ...(input.cwd ? { cwd: input.cwd } : {}),
      ...(input.durationMs !== undefined ? { durationMs: input.durationMs } : {}),
    };
    this.hmrHistory.unshift(entry);
    if (this.hmrHistory.length > 60) this.hmrHistory.length = 60;
    this.emit('hmr', entry);
    return entry;
  }

  /**
   * 开始监听工作区。同一目录重复调用只更新基线，不会重建监听；
   * 不同目录各自并存，不会互相顶掉。
   * @param cwd 工作区目录
   * @param baselineProvider 返回当前线程基线；文件变动广播 Diff 时用它标注改动归属。
   *   不传时退化为 `snapshot` 模式：当前所有改动都视为任务前已有，避免把历史脏改动误报成本轮交付。
   */
  watchWorkspace(cwd: string, baselineProvider?: () => GitBaseline | null): void {
    const target = resolve(cwd);
    const existing = this.workspaces.get(target);
    if (existing) {
      existing.baselineProvider = baselineProvider ?? null;
      return;
    }
    if (!existsSync(target)) return;
    const entry: WatchedWorkspace = {
      cwd: target,
      watcher: null,
      debounceTimer: null,
      diffAbort: null,
      baselineProvider: baselineProvider ?? null,
    };
    this.workspaces.set(target, entry);
    try {
      entry.watcher = watch(target, { recursive: true }, (_eventType, filename) => {
        const rel = typeof filename === 'string' ? filename : '';
        if (rel && isIgnoredPath(rel)) return;
        this.recordHmr({
          kind: 'file-change',
          summary: rel ? `文件变更: ${rel.replace(/\\/gu, '/')}` : '工作区文件发生变更',
          modules: rel ? [rel.replace(/\\/gu, '/')] : [],
          cwd: target,
        });
        this.scheduleDiffRefresh(target);
      });
    } catch {
      entry.watcher = null;
    }
  }

  private scheduleDiffRefresh(target: string): void {
    const entry = this.workspaces.get(target);
    if (!entry) return;
    if (entry.debounceTimer) clearTimeout(entry.debounceTimer);
    entry.diffAbort?.abort();
    const controller = new AbortController();
    entry.diffAbort = controller;
    entry.debounceTimer = setTimeout(() => {
      const baseline = entry.baselineProvider?.() ?? null;
      void collectWorkspaceDiff(target, controller.signal, {
        baseline,
        // 有基线时按基线区分归属；无基线时保守标为任务前已有，不冒充本轮交付。
        ownership: baseline ? 'baseline' : 'snapshot',
      }).then((diff: WorkspaceDiff) => {
        // 只校验该目录仍在监听中，不再要求它是「唯一活动目录」。
        if (!controller.signal.aborted && this.workspaces.has(target)) {
          this.emit('diff', diff);
        }
      }).catch(() => {});
    }, 260);
  }

  /**
   * 停止监听。
   * @param cwd 只停该目录；不传时停止全部监听（进程退出、测试清理用）。
   */
  stopWatch(cwd?: string): void {
    if (cwd === undefined) {
      for (const target of [...this.workspaces.keys()]) this.stopWatch(target);
      return;
    }
    const target = resolve(cwd);
    const entry = this.workspaces.get(target);
    if (!entry) return;
    if (entry.debounceTimer) {
      clearTimeout(entry.debounceTimer);
      entry.debounceTimer = null;
    }
    entry.diffAbort?.abort();
    entry.diffAbort = null;
    if (entry.watcher) {
      entry.watcher.close();
      entry.watcher = null;
    }
    this.workspaces.delete(target);
  }

  dispose(): void {
    this.stopWatch();
    this.listeners.clear();
  }
}
