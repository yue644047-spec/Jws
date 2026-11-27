import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { atomicWrite } from '../atomic.ts';
import { displayTime } from '../assistant/time.ts';

/** 共同记忆的事实条目：只放确定的、可回查的东西，推断留在任务输出里。 */
export type MemoryEntry = {
  id: string;
  kind: 'fact' | 'person' | 'project';
  subject: string;
  text: string;
  refs: { taskId?: string; itemId?: string; at: number }[];
  tags: string[];
  createdAt: number;
  updatedAt: number;
  revision: number;
};

type MemoryState = { version: 1; entries: MemoryEntry[] };

const IGNORED = new Set([
  '今天', '明天', '后天', '需要', '准备', '整理', '项目', '给', '我', '你', '的', '了', '是', '在', '发', '发送',
  '完成', '任务', '资料', '一下', '这个', '那个', '我们', '他们', '可以', '已经', '还是', '然后', '关于', '一个'
]);

/** 中文分词用 Intl.Segmenter，不引入第三方词表；检索只要求够用的召回。 */
export function termsOf(text: string): string[] {
  const segmenter = new Intl.Segmenter('zh-CN', { granularity: 'word' });
  const result: string[] = [];
  for (const part of segmenter.segment(text)) {
    if (!part.isWordLike || part.segment.length < 2) continue;
    const word = part.segment.toLowerCase();
    if (IGNORED.has(word)) continue;
    if (!result.includes(word)) result.push(word);
  }
  return result;
}

export class MemoryStore {
  private file: string;
  private state: MemoryState;
  private clock: () => number;
  private timeZone: string;

  constructor(dataDir: string, timeZone: string, clock: () => number = Date.now) {
    this.clock = clock;
    this.timeZone = timeZone;
    mkdirSync(join(dataDir, 'runtime'), { recursive: true });
    this.file = join(dataDir, 'runtime', 'memory.json');
    this.state = existsSync(this.file) ? JSON.parse(readFileSync(this.file, 'utf8')) as MemoryState
      : { version: 1, entries: [] };
    if (this.state.version !== 1 || !Array.isArray(this.state.entries)) throw new Error('共同记忆文件无效，原文件已保留');
  }

  all(): MemoryEntry[] {
    return structuredClone(this.state.entries);
  }

  /** 按词打分召回；同一事实被多个词命中只加一次分。 */
  query(text: string, limit = 5): { entry: MemoryEntry; score: number; matched: string[] }[] {
    const terms = termsOf(text);
    if (!terms.length) return [];
    const scored = this.state.entries.map(entry => {
      const subject = entry.subject.toLowerCase();
      const tags = entry.tags.map(tag => tag.toLowerCase());
      const body = entry.text.toLowerCase();
      const matched = terms.filter(term => subject.includes(term) || tags.includes(term) || body.includes(term));
      const score = matched.reduce((total, term) =>
        total + (subject.includes(term) ? 3 : 0) + (tags.includes(term) ? 2 : 0) + (body.includes(term) ? 1 : 0), 0);
      return { entry, score, matched };
    }).filter(value => value.score > 0).sort((a, b) => b.score - a.score || b.entry.updatedAt - a.entry.updatedAt);
    return structuredClone(scored.slice(0, limit));
  }

  /** 同样的主体和内容只保留一条，新的引用并进去，避免记忆被同一次协作刷屏。 */
  remember(input: { kind: MemoryEntry['kind']; subject: string; text: string; tags?: string[]; refs?: MemoryEntry['refs'] }): MemoryEntry {
    const now = this.clock();
    const subject = input.subject.trim().slice(0, 100);
    const text = input.text.trim().slice(0, 800);
    if (!subject || !text) throw new Error('记忆条目需要主体和内容');
    const key = subject.replace(/\s+/g, '') + '|' + text.replace(/\s+/g, '').slice(0, 80);
    const existing = this.state.entries.find(entry => entry.kind === input.kind &&
      entry.subject.replace(/\s+/g, '') + '|' + entry.text.replace(/\s+/g, '').slice(0, 80) === key);
    if (existing) {
      existing.refs = mergeRefs(existing.refs, input.refs ?? []);
      existing.tags = [...new Set([...existing.tags, ...(input.tags ?? [])])].slice(0, 8);
      existing.updatedAt = now;
      existing.revision++;
      this.persist();
      return structuredClone(existing);
    }
    const entry: MemoryEntry = {
      id: randomBytes(12).toString('hex'), kind: input.kind, subject, text,
      refs: (input.refs ?? []).slice(0, 20), tags: [...new Set(input.tags ?? [])].slice(0, 8),
      createdAt: now, updatedAt: now, revision: 1
    };
    this.state.entries.push(entry);
    this.state.entries = this.state.entries.slice(-800);
    this.persist();
    this.exportMarkdown();
    return structuredClone(entry);
  }

  private persist(): void {
    atomicWrite(this.file, JSON.stringify(this.state, null, 2) + '\n');
  }

  /** 可读导出：人可以打开、修改、备份；JSON 仍是权威。 */
  exportMarkdown(): void {
    const lines = ['# 共同记忆', '', '由协作运行时维护。事实来自已完成的交办，原文和来源留在收集箱。', ''];
    for (const entry of [...this.state.entries].reverse()) {
      lines.push('## ' + entry.subject, '', entry.text, '');
      if (entry.tags.length) lines.push('标签：' + entry.tags.join('、'), '');
      if (entry.refs.length) lines.push('来源：' + entry.refs.map(ref =>
        (ref.taskId ? '任务 ' + ref.taskId.slice(0, 8) : '条目 ' + ref.itemId?.slice(0, 8)) + ' · ' +
        displayTime(ref.at, this.timeZone)).join('；'), '');
      lines.push('更新：' + displayTime(entry.updatedAt, this.timeZone), '');
    }
    try { atomicWrite(join(this.file, '..', 'memory.md'), lines.join('\n')); } catch { /* 导出失败不影响检索 */ }
  }
}

function mergeRefs(current: MemoryEntry['refs'], incoming: MemoryEntry['refs']): MemoryEntry['refs'] {
  const seen = new Set(current.map(ref => JSON.stringify(ref)));
  const result = [...current];
  for (const ref of incoming) {
    const key = JSON.stringify(ref);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(ref);
  }
  return result.slice(-20);
}
