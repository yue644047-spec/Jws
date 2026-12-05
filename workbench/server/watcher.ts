import { randomUUID } from 'node:crypto';
import { existsSync, watch } from 'node:fs';
import type { FSWatcher } from 'node:fs';
import { resolve } from 'node:path';
import { collectWorkspaceDiff } from './git.ts';
import type { HmrEvent, WorkspaceDiff } from './types.ts';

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

export class LiveWorkspaceMonitor {
  private readonly listeners = new Set<LiveBroadcastListener>();
  private readonly hmrHistory: HmrEvent[] = [];
  private activeCwd: string | null = null;
  private watcher: FSWatcher | null = null;
  private debounceTimer: NodeJS.Timeout | null = null;
  private diffAbort: AbortController | null = null;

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

  watchWorkspace(cwd: string): void {
    const target = resolve(cwd);
    if (this.activeCwd === target && this.watcher) return;
    this.stopWatch();
    if (!existsSync(target)) return;
    this.activeCwd = target;
    try {
      this.watcher = watch(target, { recursive: true }, (_eventType, filename) => {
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
      this.watcher = null;
    }
  }

  private scheduleDiffRefresh(target: string): void {
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.diffAbort?.abort();
    const controller = new AbortController();
    this.diffAbort = controller;
    this.debounceTimer = setTimeout(() => {
      void collectWorkspaceDiff(target, controller.signal).then((diff: WorkspaceDiff) => {
        if (!controller.signal.aborted && this.activeCwd === target) {
          this.emit('diff', diff);
        }
      }).catch(() => {});
    }, 260);
  }

  stopWatch(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    this.diffAbort?.abort();
    this.diffAbort = null;
    if (this.watcher) {
      this.watcher.close();
      this.watcher = null;
    }
    this.activeCwd = null;
  }

  dispose(): void {
    this.stopWatch();
    this.listeners.clear();
  }
}
