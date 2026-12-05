import { Operations } from '../lifecycle.ts';
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWrite } from '../atomic.ts';
import type { ExternalConfig, ExternalRule } from '../config.ts';
import type { Store } from '../store.ts';
import { dayKey, isQuiet } from '../assistant/time.ts';
import { fetchText } from '../crypto/sources.ts';

/** OKX 公开行情的最小采集：只读 ticker，不需要账号和密钥。 */
export type OkxQuote = {
  symbol: string;
  last: number;
  open24h: number;
  high24h: number;
  low24h: number;
  change24h: number;
  at: number;
};

export type OkxEvent = { title: string; text: string };

type RuleState = { armed: boolean; lastTriggeredAt: number };

type MonitorState = {
  version: 1;
  ticks: number;
  lastTickAt: number | null;
  lastError: string;
  lastErrorAt: number;
  prices: Record<string, OkxQuote>;
  rules: Record<string, RuleState>;
  recent: { itemId: string; title: string; at: number }[];
  lastNotifyAt: number;
};

export type OkxMonitorOptions = {
  notify: (message: { title: string; text: string }) => Promise<unknown>;
  /** 事件写入收集箱后回调，交给事项提取和模型分类。 */
  onItem?: (itemId: string) => void;
  clock?: () => number;
  fetchJson?: (url: string, signal?: AbortSignal) => Promise<unknown>;
  quietHours?: number[];
  timeZone?: string;
};

const OKX_TICKER = 'https://www.okx.com/api/v5/market/ticker?instId=';
const NOTIFY_GAP = 3_600_000;

function emptyState(): MonitorState {
  return {
    version: 1, ticks: 0, lastTickAt: null, lastError: '', lastErrorAt: 0,
    prices: {}, rules: {}, recent: [], lastNotifyAt: 0
  };
}

function formatPrice(value: number): string {
  return new Intl.NumberFormat('en-US', {
    maximumFractionDigits: value < 1 ? 4 : 2,
    minimumFractionDigits: 0
  }).format(value);
}

function formatChange(value: number): string {
  return (value >= 0 ? '+' : '') + value.toFixed(2) + '%';
}

export function ruleKey(rule: ExternalRule): string {
  return rule.symbol + ':' + rule.type + ':' + rule.value;
}

export function matchesRule(rule: ExternalRule, quote: OkxQuote): boolean {
  if (rule.type === 'price-above') return quote.last >= rule.value;
  if (rule.type === 'price-below') return quote.last <= rule.value;
  return Math.abs(quote.change24h) >= rule.value;
}

export function describeRule(rule: ExternalRule, quote: OkxQuote): OkxEvent {
  const base = quote.symbol.split('-')[0];
  const price = formatPrice(quote.last) + ' USDT';
  const change = formatChange(quote.change24h);
  if (rule.type === 'change24h') {
    const direction = quote.change24h >= 0 ? '涨' : '跌';
    return {
      title: base + ' 24 小时' + direction + ' ' + Math.abs(quote.change24h).toFixed(1) + '%',
      text: quote.symbol + ' 24 小时' + direction + ' ' + Math.abs(quote.change24h).toFixed(2) + '%，现价 ' + price +
        '，24 小时高点 ' + formatPrice(quote.high24h) + '、低点 ' + formatPrice(quote.low24h) +
        '。触发规则：24 小时变化达到 ' + rule.value + '%。'
    };
  }
  const above = rule.type === 'price-above';
  return {
    title: base + ' 到价 ' + formatPrice(quote.last),
    text: quote.symbol + ' 现价 ' + price + '，已' + (above ? '高于' : '低于') + '关注价 ' + formatPrice(rule.value) +
      ' USDT。24 小时变化 ' + change + '。触发规则：' + (above ? '价格高于 ' : '价格低于 ') + rule.value + '。'
  };
}

/** 解析 OKX ticker 响应；字段异常时抛错，让本轮记录失败而不是写入坏价格。 */
export function parseTicker(raw: unknown, symbol: string): OkxQuote {
  const value = raw as { code?: string; data?: Record<string, unknown>[]; msg?: string };
  if (!value || value.code !== '0') throw new Error('OKX 返回异常：' + (value?.msg || value?.code || '无响应'));
  const row = value.data?.[0];
  if (!row) throw new Error('OKX 没有返回行情数据');
  const last = Number(row.last);
  const open = Number(row.open24h);
  if (!Number.isFinite(last) || last <= 0) throw new Error('OKX 现价不是有效数字');
  if (!Number.isFinite(open) || open <= 0) throw new Error('OKX 24 小时开盘价不是有效数字');
  const at = Number(row.ts);
  return {
    symbol,
    last,
    open24h: open,
    high24h: Number(row.high24h) || last,
    low24h: Number(row.low24h) || last,
    change24h: (last - open) / open * 100,
    at: Number.isFinite(at) && at > 0 ? at : Date.now()
  };
}

async function defaultFetchJson(url: string, signal?: AbortSignal): Promise<unknown> {
  return JSON.parse(await fetchText(url, signal));
}

export class OkxMonitor {
  private operations = new Operations();
  private cancellation = new AbortController();
  private config: ExternalConfig;
  private store: Store;
  private options: OkxMonitorOptions;
  private clock: () => number;
  private fetchJson: (url: string, signal?: AbortSignal) => Promise<unknown>;
  private quietHours: number[];
  private timeZone: string;
  private root: string;
  private state: MonitorState;
  private timer?: ReturnType<typeof setInterval>;
  private busy = false;
  private stopped = false;
  private running = false;

  constructor(dataDir: string, store: Store, config: ExternalConfig, options: OkxMonitorOptions) {
    this.config = config;
    this.store = store;
    this.options = options;
    this.clock = options.clock ?? Date.now;
    this.fetchJson = options.fetchJson ?? defaultFetchJson;
    this.quietHours = options.quietHours ?? [23, 8];
    this.timeZone = options.timeZone ?? 'Asia/Shanghai';
    this.root = join(dataDir, 'external', 'okx');
    mkdirSync(join(this.root, 'snapshots'), { recursive: true });
    this.state = this.load();
  }

  private load(): MonitorState {
    const file = join(this.root, 'state.json');
    if (!existsSync(file)) return emptyState();
    try {
      const value = JSON.parse(readFileSync(file, 'utf8')) as MonitorState;
      if (value.version !== 1 || typeof value.prices !== 'object' || !Array.isArray(value.recent)) {
        throw new Error('状态结构不正确');
      }
      return value;
    } catch {
      // 行情状态可以重建，不阻塞服务启动；保留坏文件便于排查。
      try { renameSync(file, file + '.bad'); } catch { /* 忽略 */ }
      return emptyState();
    }
  }

  private persist(): void {
    atomicWrite(join(this.root, 'state.json'), JSON.stringify(this.state, null, 2) + '\n');
  }

  start(): void {
    if (!this.config.enabled || this.running) return;
    this.stopped = false;
    this.cancellation = new AbortController();
    this.running = true;
    void this.tick();
    this.timer = setInterval(() => { void this.tick(); }, this.config.intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    this.stopped = true;
    this.cancellation.abort();
    this.running = false;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  async dispose(): Promise<void> { this.stop(); await this.operations.idle(); }

  /** 抓一轮行情；顺序请求，失败只影响当前标的。 */
  tick(now = this.clock()): Promise<void> { return this.operations.track(this.run(now)); }
  private async run(now: number): Promise<void> {
    if (this.busy || this.stopped) return;
    this.busy = true;
    try {
      let lastError = '';
      for (const symbol of this.config.symbols) {
        try {
          const raw = await this.fetchJson(OKX_TICKER + encodeURIComponent(symbol), this.cancellation.signal);
          if (this.stopped) return;
          const quote = parseTicker(raw, symbol);
          this.state.prices[symbol] = quote;
          this.appendSnapshot(quote);
          this.evaluate(quote, now);
        } catch (error) {
          if (this.stopped) return;
          lastError = (error instanceof Error ? error.message : '接口异常') + '（' + symbol + '）';
        }
      }
      if (this.stopped) return;
      this.state.ticks++;
      this.state.lastTickAt = now;
      if (lastError) {
        this.state.lastError = lastError;
        this.state.lastErrorAt = now;
      } else {
        this.state.lastError = '';
        this.state.lastErrorAt = 0;
      }
      this.persist();
    } finally {
      this.busy = false;
    }
  }

  private appendSnapshot(quote: OkxQuote): void {
    try {
      const day = dayKey(quote.at, this.timeZone);
      const dir = join(this.root, 'snapshots');
      mkdirSync(dir, { recursive: true });
      appendFileSync(join(dir, day + '.jsonl'), JSON.stringify(quote) + '\n');
    } catch {
      // 快照写盘失败不影响触达；下一轮会继续尝试。
    }
  }

  private evaluate(quote: OkxQuote, now: number): void {
    for (const rule of this.config.rules) {
      if (rule.symbol !== quote.symbol) continue;
      const key = ruleKey(rule);
      const state = this.state.rules[key] ?? { armed: true, lastTriggeredAt: 0 };
      if (!matchesRule(rule, quote)) {
        state.armed = true;
        this.state.rules[key] = state;
        continue;
      }
      if (!state.armed || now - state.lastTriggeredAt < this.config.cooldownMs) {
        this.state.rules[key] = state;
        continue;
      }
      const event = describeRule(rule, quote);
      // 同一分钟内同一规则只写一条；跨分钟也靠 armed 和冷却避免刷屏。
      const clientId = 'okx-' + rule.symbol.toLowerCase() + '-' + rule.type + '-' +
        String(rule.value).replace(/[^0-9.]/g, '') + '-' + Math.floor(now / 60_000);
      try {
        const result = this.store.receive({
          kind: 'notification', source: 'okx', app: 'OKX', device: 'desktop-okx', clientId,
          title: event.title, text: event.text, createdAt: now
        });
        if (result.isNew) {
          this.state.recent.unshift({ itemId: result.ack.id, title: event.title, at: now });
          this.state.recent = this.state.recent.slice(0, 12);
          this.options.onItem?.(result.ack.id);
          this.notify(event, now);
        }
      } catch {
        this.state.lastError = '写入收集箱失败';
        this.state.lastErrorAt = now;
      }
      state.armed = false;
      state.lastTriggeredAt = now;
      this.state.rules[key] = state;
    }
  }

  private notify(event: OkxEvent, now: number): void {
    if (!this.config.notify || now - this.state.lastNotifyAt < NOTIFY_GAP) return;
    if (isQuiet(now, this.timeZone, this.quietHours)) return;
    this.state.lastNotifyAt = now;
    try {
      void this.operations.track(this.options.notify({ title: 'Jws · ' + event.title, text: event.text })).catch(() => {
        if (this.stopped) return;
        this.state.lastError = '桌面提醒失败';
        this.state.lastErrorAt = this.clock();
        this.persist();
      });
    } catch {
      this.state.lastError = '桌面提醒失败';
      this.state.lastErrorAt = now;
    }
  }

  status(): {
    enabled: boolean; running: boolean; intervalMs: number; cooldownMs: number; notify: boolean;
    lastTickAt: number | null; lastError: string; lastErrorAt: number | null; ticks: number;
    symbols: { symbol: string; quote: OkxQuote | null }[];
    rules: (ExternalRule & { armed: boolean; lastTriggeredAt: number | null })[];
    recent: { itemId: string; title: string; at: number }[];
  } {
    return {
      enabled: this.config.enabled,
      running: this.running,
      intervalMs: this.config.intervalMs,
      cooldownMs: this.config.cooldownMs,
      notify: this.config.notify,
      lastTickAt: this.state.lastTickAt,
      lastError: this.state.lastError,
      lastErrorAt: this.state.lastErrorAt || null,
      ticks: this.state.ticks,
      symbols: this.config.symbols.map(symbol => ({ symbol, quote: this.state.prices[symbol] ?? null })),
      rules: this.config.rules.map(rule => {
        const state = this.state.rules[ruleKey(rule)];
        return { ...rule, armed: state?.armed ?? true, lastTriggeredAt: state?.lastTriggeredAt ?? null };
      }),
      recent: this.state.recent
    };
  }
}
