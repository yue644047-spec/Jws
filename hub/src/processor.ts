import { Operations } from './lifecycle.ts';
import type { Config } from './config.ts';
import { classify, describeImage, fallbackAi } from './ai.ts';
import { Store } from './store.ts';
import type { Item } from './store.ts';

export class Processor {
  private operations = new Operations();
  private cancellation = new AbortController();
  private queued = new Set<string>();
  private running = false;
  private stopped = false;
  private cfg: Config;
  private store: Store;
  private processed: (item: Item) => void;
  constructor(cfg: Config, store: Store, processed: (item: Item) => void = () => {}) { this.cfg = cfg; this.store = store; this.processed = processed; }
  private report(id: string): void { const item = this.store.get(id); if (item) { try { this.processed(item); } catch { console.error('Jws：助手处理尚未完成，来源已保留'); } } }
  recover(): void {
    for (const item of this.store.list(Number.MAX_SAFE_INTEGER).items) {
      if (item.status === 'new' || item.status === 'processing') this.enqueue(item.id);
    }
  }
  enqueue(id: string): void { this.queued.add(id); queueMicrotask(() => void this.operations.track(this.drain()).catch(() => {
    console.error('Jws：处理暂停，未完成记录保留在磁盘');
  })); }
  stop(): void { this.stopped = true; this.cancellation.abort(); }
  async dispose(): Promise<void> { this.stop(); await this.operations.idle(); }
  private async drain(): Promise<void> {
    if (this.running || this.stopped) return;
    this.running = true;
    try {
      while (this.queued.size && !this.stopped) {
        const id = this.queued.values().next().value!;
        this.queued.delete(id);
        let item = this.store.get(id);
        if (!item) continue;
        try {
          item = this.store.update(id, { status: 'processing', error: null })!;
          if (!this.cfg.enableAi || item.signals?.verificationCode) {
            this.store.update(id, { status: 'done', ai: fallbackAi(item), error: null });
            this.report(id);
            continue;
          }
          if (item.image) {
            const bytes = this.store.raw(item.image.slice('raw/'.length));
            if (!bytes) throw new Error('原始图片不存在');
            const description = await describeImage(this.cfg, bytes.toString('base64'), item.text, this.cancellation.signal);
            item = { ...item, text: [item.text, description].filter(Boolean).join('\n') };
          }
          const ai = await classify(this.cfg, item, this.cancellation.signal);
          this.store.update(id, { status: 'done', ai, error: null });
          this.report(id);
        } catch {
          this.store.update(id, { status: 'failed', ai: fallbackAi(item), error: 'AI 暂不可用，原始内容已保留，可稍后重试' });
          this.report(id);
        }
      }
    } finally { this.running = false; }
  }
}
