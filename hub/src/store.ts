import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { atomicWrite } from './atomic.ts';
import { analyzeMessage } from './signals.ts';
import type { MessageSignals } from './signals.ts';

export type Kind = 'text' | 'url' | 'image' | 'notification' | 'clipboard' | 'voice';
export type AiResult = { category: string; title: string; summary: string; tags: string[]; actions: string[] };
type Receipt = { device: string; clientId: string; fingerprint: string };
export interface Item {
  id: string; kind: Kind; source: string; app: string | null; device: string | null;
  title: string; text: string; url: string | null; image: string | null;
  createdAt: number; receivedAt: number; hash: string;
  status: 'new' | 'processing' | 'done' | 'failed'; merged: number;
  ai: AiResult | null; error: string | null; receipts?: Receipt[];
  signals?: MessageSignals;
}
export interface NewItem {
  kind: Kind; source: string; app?: string; device?: string; clientId?: string;
  title?: string; text: string; url?: string; image?: string; createdAt?: number;
}
export interface Ack {
  accepted: true; id: string; status: Item['status']; merged: number;
  duplicate: boolean; clientId: string | null; device: string | null;
}
export class ConflictError extends Error {}
const DAY = 86_400_000;
const digest = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const receiptKey = (device: string, clientId: string) => JSON.stringify([device, clientId]);

/** Markdown 含完整恢复记录；JSON 仅作索引。确认必须在 Markdown 原子落盘之后。 */
export class Store {
  private items = new Map<string, Item>();
  private paths = new Map<string, string>();
  private receipts = new Map<string, { itemId: string; fingerprint: string }>();
  private byHash = new Map<string, string>();
  readonly dataDir: string;
  private clock: () => number;

  constructor(dataDir: string, clock: () => number = Date.now) {
    this.dataDir = dataDir;
    this.clock = clock;
    for (const part of ['items', 'raw', 'state']) mkdirSync(join(dataDir, part), { recursive: true });
    this.load();
  }

  private load(): void {
    const root = join(this.dataDir, 'items');
    for (const day of readdirSync(root, { withFileTypes: true })) {
      if (!day.isDirectory() || !/^\d{4}-\d{2}-\d{2}$/.test(day.name)) continue;
      for (const file of readdirSync(join(root, day.name))) {
        if (!/^[a-z0-9]+\.md$/.test(file)) continue;
        const path = join(root, day.name, file);
        const match = readFileSync(path, 'utf8').match(/<!-- jws-record-v1:([A-Za-z0-9+/=]+) -->\s*$/);
        if (!match) continue;
        const item = JSON.parse(Buffer.from(match[1], 'base64').toString('utf8')) as Item;
        if (!item.id || item.id + '.md' !== file || !Array.isArray(item.receipts)) {
          throw new Error('归档记录损坏：' + day.name + '/' + file);
        }
        this.items.set(item.id, item);
        this.paths.set(item.id, path);
      }
    }
    const legacy = join(this.dataDir, 'state', 'items.json');
    if (existsSync(legacy)) {
      let rows: Item[] = [];
      try {
        const parsed: unknown = JSON.parse(readFileSync(legacy, 'utf8'));
        if (!Array.isArray(parsed)) throw new Error('无效索引');
        rows = parsed as Item[];
      } catch (error) {
        if (this.items.size === 0) throw new Error('索引损坏且没有可恢复的归档记录', { cause: error });
      }
      // 导入旧实现的数据，不覆盖已经存在的 Markdown 恢复记录。
      for (const item of rows) if (item.id && !this.items.has(item.id)) {
        this.commit({ ...item, receipts: item.receipts ?? [] });
      }
    }
    for (const item of [...this.items.values()].sort((a, b) => a.receivedAt - b.receivedAt)) this.index(item);
    this.writeIndex();
  }

  private index(item: Item): void {
    this.byHash.set(item.hash, item.id);
    for (const r of item.receipts ?? []) {
      const key = receiptKey(r.device, r.clientId);
      const previous = this.receipts.get(key);
      if (previous && previous.itemId !== item.id) throw new Error('检测到重复提交标识');
      this.receipts.set(key, { itemId: item.id, fingerprint: r.fingerprint });
    }
  }
  private writeIndex(): void {
    try { atomicWrite(join(this.dataDir, 'state', 'items.json'), JSON.stringify([...this.items.values()])); }
    catch { console.error('Jws：索引写入失败，下次启动将从归档重建'); }
  }

  private commit(item: Item): void {
    const path = this.paths.get(item.id) ?? join(this.dataDir, 'items',
      new Date(item.receivedAt).toISOString().slice(0, 10), item.id + '.md');
    mkdirSync(dirname(path), { recursive: true });
    const oneLine = (s: string) => s.replace(/[\r\n]/g, ' ');
    const fence = String.fromCharCode(96).repeat(Math.max(3,
      ...(item.text.match(/\x60+/g) ?? []).map(x => x.length + 1)));
    const metadata = ['---', 'id: ' + item.id, 'kind: ' + item.kind, 'source: ' + JSON.stringify(item.source),
      'created: ' + new Date(item.createdAt).toISOString(), 'status: ' + item.status,
      'category: ' + JSON.stringify(item.ai?.category ?? '未分类'), 'tags: ' + JSON.stringify(item.ai?.tags ?? []),
      'device: ' + JSON.stringify(item.device), 'app: ' + JSON.stringify(item.app), 'merged: ' + item.merged,
      'sensitive: ' + (item.signals?.sensitive === true), '---'];
    const lines = [...metadata, '', '# ' + oneLine(item.ai?.title || item.title || item.text.slice(0, 20) || '屏幕采集'), '',
      item.ai?.summary ? '> ' + oneLine(item.ai.summary) : '', '',
      ...(item.ai?.actions ?? []).map(a => '- [ ] ' + oneLine(a)), '',
      item.url ? '原文链接：' + item.url : '', item.image ? '图片：' + item.image : '', '',
      ...(item.signals?.verificationCode ? ['自动识别：验证码（敏感内容，已保留在原文和结构化记录中）', ''] : []),
      ...(item.signals?.pickupCode ? ['取件码：' + item.signals.pickupCode, ''] : []),
      '## 原文', fence, item.text, fence, '',
      item.error ? '> 处理失败：' + oneLine(item.error) : '', '',
      '<!-- jws-record-v1:' + Buffer.from(JSON.stringify(item)).toString('base64') + ' -->', ''];
    atomicWrite(path, lines.join('\n'));
    this.paths.set(item.id, path);
    this.items.set(item.id, item);
    this.index(item);
    this.writeIndex();
  }

  receive(input: NewItem): { ack: Ack; isNew: boolean } {
    const fingerprint = digest(JSON.stringify({ kind: input.kind, source: input.source, app: input.app ?? null,
      title: input.title ?? '', text: input.text, url: input.url ?? null, image: input.image ?? null,
      createdAt: input.createdAt ?? null }));
    const key = input.clientId && input.device ? receiptKey(input.device, input.clientId) : null;
    const previous = key ? this.receipts.get(key) : undefined;
    const makeAck = (item: Item, duplicate: boolean): Ack => ({ accepted: true, id: item.id, status: item.status,
      merged: item.merged, duplicate, clientId: input.clientId ?? null, device: input.device ?? null });
    if (previous) {
      if (previous.fingerprint !== fingerprint) throw new ConflictError('同一 clientId 已用于不同内容');
      return { ack: makeAck(this.items.get(previous.itemId)!, true), isNew: false };
    }
    const hash = digest(JSON.stringify([input.kind, input.app ?? '', input.text.trim(), input.url ?? '', input.image ?? '']));
    const existing = this.items.get(this.byHash.get(hash) ?? '');
    const now = this.clock();
    const receipt: Receipt[] = key ? [{ device: input.device!, clientId: input.clientId!, fingerprint }] : [];
    if (existing && now - existing.receivedAt < DAY) {
      const merged = { ...existing, receivedAt: now, merged: existing.merged + 1,
        receipts: [...(existing.receipts ?? []), ...receipt] };
      this.commit(merged);
      return { ack: makeAck(merged, false), isNew: false };
    }
    let image: string | null = null;
    if (input.image) {
      const bytes = Buffer.from(input.image, 'base64');
      image = 'raw/' + digest(bytes) + (bytes[0] === 0x89 ? '.png' : '.jpg');
      if (!existsSync(join(this.dataDir, image))) atomicWrite(join(this.dataDir, image), bytes);
    }
    const item: Item = { id: now.toString(36) + randomBytes(6).toString('hex'), kind: input.kind,
      source: input.source, app: input.app ?? null, device: input.device ?? null,
      title: input.title ?? '', text: input.text, url: input.url ?? null, image,
      createdAt: input.createdAt ?? now, receivedAt: now, hash, status: 'new', merged: 1,
      ai: null, error: null, receipts: receipt,
      signals: input.kind === 'image' ? { sensitive: false } : analyzeMessage(input.text, input.title ?? '', input.createdAt ?? now) };
    this.commit(item);
    return { ack: makeAck(item, false), isNew: true };
  }

  get(id: string): Item | undefined { return this.items.get(id); }
  findByReceipt(device: string, clientId: string): string | undefined {
    return this.receipts.get(receiptKey(device, clientId))?.itemId;
  }
  update(id: string, patch: Partial<Pick<Item, 'status' | 'ai' | 'error'>>): Item | undefined {
    const item = this.items.get(id);
    if (!item) return undefined;
    const next = { ...item, ...patch };
    this.commit(next);
    return next;
  }
  list(limit = 50, offset = 0, filter?: { kind?: string; status?: string; q?: string }): { total: number; items: Item[] } {
    let rows = [...this.items.values()];
    if (filter?.kind) rows = rows.filter(x => x.kind === filter.kind);
    if (filter?.status) rows = rows.filter(x => x.status === filter.status);
    if (filter?.q) {
      const q = filter.q.toLocaleLowerCase();
      rows = rows.filter(x => [x.title, x.text, x.url, x.ai?.title, x.ai?.summary, ...(x.ai?.tags ?? [])]
        .filter(Boolean).join('\n').toLocaleLowerCase().includes(q));
    }
    rows.sort((a, b) => b.receivedAt - a.receivedAt);
    return { total: rows.length, items: rows.slice(offset, offset + limit) };
  }
  stats() {
    const rows = [...this.items.values()];
    return { total: rows.length, pending: rows.filter(x => x.status === 'new' || x.status === 'processing').length,
      failed: rows.filter(x => x.status === 'failed').length };
  }
  raw(name: string): Buffer | undefined {
    if (basename(name) !== name || !/^[a-f0-9]{64}\.(png|jpg)$/.test(name)) return undefined;
    const path = join(this.dataDir, 'raw', name);
    return existsSync(path) ? readFileSync(path) : undefined;
  }
}
