import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

export type TrafficProvider = 'deepseek' | 'codex' | 'antigravity' | 'trae' | 'ollama';

export type TrafficCallStatus = 'ok' | 'rate_limited' | 'timeout' | 'error';

export interface TrafficBudgetConfig {
  dailyTokenLimit: number;
  threadTokenLimit: number;
  rpmLimit: number;
  warningRatio: number;
  maxRetriesOnRateLimit: number;
}

export interface TrafficLedgerEntry {
  id: string;
  at: number;
  provider: TrafficProvider;
  model: string;
  domainId: string;
  projectId?: string;
  threadId?: string;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  durationMs: number;
  status: TrafficCallStatus;
  error?: string;
}

export interface TrafficProviderStat {
  provider: TrafficProvider;
  calls: number;
  errors: number;
  totalTokens: number;
  avgDurationMs: number;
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
  byProvider: TrafficProviderStat[];
  byDomain: Record<string, { calls: number; totalTokens: number }>;
  recent: TrafficLedgerEntry[];
}

export class TrafficBudgetError extends Error {
  readonly scope: 'daily' | 'thread';
  readonly used: number;
  readonly limit: number;

  constructor(scope: 'daily' | 'thread', used: number, limit: number) {
    super(
      scope === 'daily'
        ? `今日全局流量预算已耗尽（${used}/${limit} tokens），任务已暂停等待确认`
        : `当前线程流量预算已耗尽（${used}/${limit} tokens），任务已暂停等待确认`,
    );
    this.name = 'TrafficBudgetError';
    this.scope = scope;
    this.used = used;
    this.limit = limit;
  }
}

export const DEFAULT_TRAFFIC_BUDGET: TrafficBudgetConfig = {
  dailyTokenLimit: 2_000_000,
  threadTokenLimit: 300_000,
  rpmLimit: 30,
  warningRatio: 0.8,
  maxRetriesOnRateLimit: 2,
};

function atomicWriteJson(targetPath: string, data: unknown): void {
  mkdirSync(resolve(targetPath, '..'), { recursive: true });
  const tmp = `${targetPath}.${randomUUID()}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
  renameSync(tmp, targetPath);
}

function localDayKey(ts: number): string {
  const d = new Date(ts);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function estimateTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  let other = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0x4e00 && code <= 0x9fff) cjk++;
    else other++;
  }
  return Math.max(1, Math.ceil(cjk * 0.75 + other / 4));
}

function isRateLimitError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error ?? '');
  return /\b429\b|rate[\s_-]?limit|too many requests|quota/iu.test(msg);
}

function isTimeoutError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error ?? '');
  return /超时|timeout|timed out|abort/iu.test(msg);
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolveSleep, rejectSleep) => {
    if (signal?.aborted) {
      rejectSleep(new Error('任务已取消'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolveSleep();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      rejectSleep(new Error('任务已取消'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export interface TrafficWrapMeta {
  provider: TrafficProvider;
  model: string;
  domainId?: string;
  projectId?: string;
  threadId?: string;
  promptText: string;
  signal?: AbortSignal;
  extractResponseText?: (result: unknown) => string;
}

export class TrafficGuard extends EventEmitter {
  private readonly dir: string;
  private readonly ledgerPath: string;
  private readonly budgetPath: string;
  private readonly clock: () => number;
  private budget: TrafficBudgetConfig;
  private entries: TrafficLedgerEntry[] = [];
  private recentRequestTimestamps: number[] = [];

  constructor(dataDir: string, options?: { budget?: Partial<TrafficBudgetConfig>; clock?: () => number }) {
    super();
    this.dir = join(dataDir, 'traffic');
    this.ledgerPath = join(this.dir, 'ledger.json');
    this.budgetPath = join(this.dir, 'budget.json');
    this.clock = options?.clock ?? Date.now;
    this.budget = { ...DEFAULT_TRAFFIC_BUDGET, ...(options?.budget ?? {}) };
    this.load();
  }

  private load(): void {
    if (existsSync(this.budgetPath)) {
      try {
        const raw = JSON.parse(readFileSync(this.budgetPath, 'utf8')) as Partial<TrafficBudgetConfig>;
        this.budget = this.sanitizeBudget({ ...this.budget, ...raw });
      } catch { /* keep defaults */ }
    }
    if (existsSync(this.ledgerPath)) {
      try {
        const raw = JSON.parse(readFileSync(this.ledgerPath, 'utf8')) as { entries?: TrafficLedgerEntry[] };
        if (Array.isArray(raw.entries)) {
          this.entries = raw.entries.slice(-2000);
        }
      } catch { /* start clean */ }
    }
  }

  private persistLedger(): void {
    try {
      atomicWriteJson(this.ledgerPath, { version: 1, entries: this.entries.slice(-2000) });
    } catch { /* ignore disk flush error to avoid breaking active call */ }
  }

  private sanitizeBudget(input: Partial<TrafficBudgetConfig>): TrafficBudgetConfig {
    const posInt = (val: unknown, fallback: number, min = 1) =>
      typeof val === 'number' && Number.isFinite(val) && val >= min ? Math.floor(val) : fallback;
    const ratio = typeof input.warningRatio === 'number' && Number.isFinite(input.warningRatio)
      ? Math.max(0.1, Math.min(0.99, input.warningRatio))
      : this.budget.warningRatio;
    return {
      dailyTokenLimit: posInt(input.dailyTokenLimit, this.budget.dailyTokenLimit, 1000),
      threadTokenLimit: posInt(input.threadTokenLimit, this.budget.threadTokenLimit, 1000),
      rpmLimit: posInt(input.rpmLimit, this.budget.rpmLimit, 1),
      warningRatio: ratio,
      maxRetriesOnRateLimit: posInt(input.maxRetriesOnRateLimit, this.budget.maxRetriesOnRateLimit, 0),
    };
  }

  getBudget(): TrafficBudgetConfig {
    return { ...this.budget };
  }

  updateBudget(patch: Partial<TrafficBudgetConfig>): TrafficBudgetConfig {
    this.budget = this.sanitizeBudget({ ...this.budget, ...patch });
    atomicWriteJson(this.budgetPath, this.budget);
    this.emit('summary', this.getSummary());
    return this.getBudget();
  }

  getTodayTokens(): number {
    const key = localDayKey(this.clock());
    let total = 0;
    for (const row of this.entries) {
      if (localDayKey(row.at) === key) total += row.totalTokens;
    }
    return total;
  }

  getThreadTokens(threadId: string): number {
    let total = 0;
    for (const row of this.entries) {
      if (row.threadId === threadId) total += row.totalTokens;
    }
    return total;
  }

  assertBudget(threadId?: string, threadLimitOverride?: number): void {
    const todayUsed = this.getTodayTokens();
    if (todayUsed >= this.budget.dailyTokenLimit) {
      throw new TrafficBudgetError('daily', todayUsed, this.budget.dailyTokenLimit);
    }
    if (threadId) {
      const limit = threadLimitOverride && threadLimitOverride > 0
        ? threadLimitOverride
        : this.budget.threadTokenLimit;
      const threadUsed = this.getThreadTokens(threadId);
      if (threadUsed >= limit) {
        throw new TrafficBudgetError('thread', threadUsed, limit);
      }
    }
  }

  private pruneWindow(now: number): void {
    const cutoff = now - 60_000;
    while (this.recentRequestTimestamps.length > 0 && this.recentRequestTimestamps[0]! < cutoff) {
      this.recentRequestTimestamps.shift();
    }
  }

  private async waitForRpmSlot(signal?: AbortSignal): Promise<void> {
    while (true) {
      const now = this.clock();
      this.pruneWindow(now);
      if (this.recentRequestTimestamps.length < this.budget.rpmLimit) {
        this.recentRequestTimestamps.push(now);
        return;
      }
      const oldest = this.recentRequestTimestamps[0]!;
      const waitMs = Math.max(200, Math.min(5000, oldest + 60_000 - now + 50));
      await sleep(waitMs, signal);
    }
  }

  record(entry: Omit<TrafficLedgerEntry, 'id'>): TrafficLedgerEntry {
    const full: TrafficLedgerEntry = { id: randomUUID(), ...entry };
    this.entries.push(full);
    if (this.entries.length > 2000) this.entries.splice(0, this.entries.length - 2000);
    this.persistLedger();
    this.emit('entry', full);
    this.emit('summary', this.getSummary());
    return full;
  }

  async wrap<T>(meta: TrafficWrapMeta, fn: () => Promise<T>): Promise<T> {
    this.assertBudget(meta.threadId);
    const promptTokens = estimateTokens(meta.promptText);
    const domainId = meta.domainId ?? 'code';
    let attempt = 0;

    while (true) {
      await this.waitForRpmSlot(meta.signal);
      const startedAt = this.clock();
      try {
        const result = await fn();
        const durationMs = Math.max(0, this.clock() - startedAt);
        const respText = meta.extractResponseText
          ? meta.extractResponseText(result)
          : typeof result === 'string'
            ? result
            : '';
        const completionTokens = estimateTokens(respText);
        this.record({
          at: this.clock(),
          provider: meta.provider,
          model: meta.model,
          domainId,
          projectId: meta.projectId,
          threadId: meta.threadId,
          promptTokens,
          completionTokens,
          totalTokens: promptTokens + completionTokens,
          durationMs,
          status: 'ok',
        });
        return result;
      } catch (error) {
        const durationMs = Math.max(0, this.clock() - startedAt);
        const rateLimited = isRateLimitError(error);
        const status: TrafficCallStatus = rateLimited
          ? 'rate_limited'
          : isTimeoutError(error)
            ? 'timeout'
            : 'error';
        this.record({
          at: this.clock(),
          provider: meta.provider,
          model: meta.model,
          domainId,
          projectId: meta.projectId,
          threadId: meta.threadId,
          promptTokens,
          completionTokens: 0,
          totalTokens: promptTokens,
          durationMs,
          status,
          error: error instanceof Error ? error.message.slice(0, 240) : String(error ?? ''),
        });
        if (rateLimited && attempt < this.budget.maxRetriesOnRateLimit && !meta.signal?.aborted) {
          attempt++;
          const backoffMs = Math.min(15_000, 1500 * Math.pow(2, attempt - 1));
          await sleep(backoffMs, meta.signal);
          continue;
        }
        throw error;
      }
    }
  }

  getSummary(): TrafficSummary {
    const now = this.clock();
    const dayKey = localDayKey(now);
    this.pruneWindow(now);
    const todayRows = this.entries.filter(row => localDayKey(row.at) === dayKey);
    const todayTokens = todayRows.reduce((sum, row) => sum + row.totalTokens, 0);
    const ratio = this.budget.dailyTokenLimit > 0 ? todayTokens / this.budget.dailyTokenLimit : 0;

    const providerMap = new Map<TrafficProvider, { calls: number; errors: number; totalTokens: number; durationSum: number }>();
    const byDomain: Record<string, { calls: number; totalTokens: number }> = {};

    for (const row of todayRows) {
      const p = providerMap.get(row.provider) ?? { calls: 0, errors: 0, totalTokens: 0, durationSum: 0 };
      p.calls++;
      if (row.status !== 'ok') p.errors++;
      p.totalTokens += row.totalTokens;
      p.durationSum += row.durationMs;
      providerMap.set(row.provider, p);

      const d = byDomain[row.domainId] ?? { calls: 0, totalTokens: 0 };
      d.calls++;
      d.totalTokens += row.totalTokens;
      byDomain[row.domainId] = d;
    }

    const byProvider: TrafficProviderStat[] = [...providerMap.entries()].map(([provider, stat]) => ({
      provider,
      calls: stat.calls,
      errors: stat.errors,
      totalTokens: stat.totalTokens,
      avgDurationMs: stat.calls > 0 ? Math.round(stat.durationSum / stat.calls) : 0,
    }));

    return {
      dayKey,
      todayCalls: todayRows.length,
      todayTokens,
      dailyTokenLimit: this.budget.dailyTokenLimit,
      todayUsageRatio: Math.round(ratio * 10000) / 10000,
      warningTriggered: ratio >= this.budget.warningRatio,
      budgetExceeded: todayTokens >= this.budget.dailyTokenLimit,
      rpmCurrent: this.recentRequestTimestamps.length,
      rpmLimit: this.budget.rpmLimit,
      budget: this.getBudget(),
      byProvider,
      byDomain,
      recent: this.entries.slice(-30).reverse(),
    };
  }
}
