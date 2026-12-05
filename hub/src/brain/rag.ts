import { createHash } from 'node:crypto';
import type { BrainEntry, KgEntityType } from './types.ts';

const STOP_WORDS = new Set([
  '的', '了', '在', '是', '我', '你', '他', '她', '它', '们', '这', '那', '和', '与', '或', '也', '都', '就',
  '一个', '可以', '需要', '进行', '使用', '通过', '以及', '如果', '但是', '因为', '所以', '已经', '目前',
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'have', 'not', 'are', 'was', 'were',
]);

const HASH_DIM = 128;

export function estimateTextTokens(text: string): number {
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

export function tokenize(text: string): string[] {
  const segmenter = new Intl.Segmenter('zh-CN', { granularity: 'word' });
  const result: string[] = [];
  for (const part of segmenter.segment(text)) {
    if (!part.isWordLike) continue;
    const token = part.segment.trim().toLowerCase();
    if (token.length < 2 || STOP_WORDS.has(token)) continue;
    result.push(token);
  }
  return result;
}

export function chunkText(text: string, maxChars = 480, overlap = 80): string[] {
  const cleaned = text.replace(/\r\n/gu, '\n').trim();
  if (!cleaned) return [];
  if (cleaned.length <= maxChars) return [cleaned];

  const chunks: string[] = [];
  let cursor = 0;
  while (cursor < cleaned.length) {
    let end = Math.min(cleaned.length, cursor + maxChars);
    if (end < cleaned.length) {
      const breakAt = cleaned.lastIndexOf('\n', end);
      if (breakAt > cursor + Math.floor(maxChars * 0.5)) {
        end = breakAt;
      }
    }
    const slice = cleaned.slice(cursor, end).trim();
    if (slice) chunks.push(slice);
    if (end >= cleaned.length) break;
    cursor = Math.max(cursor + 1, end - overlap);
  }
  return chunks;
}

export function hashContent(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/** Deterministic local TF hash embedding fallback when Ollama is offline. */
export function localHashEmbedding(text: string): number[] {
  const vec = new Array<number>(HASH_DIM).fill(0);
  const tokens = tokenize(text);
  if (tokens.length === 0) return vec;
  for (const token of tokens) {
    let h = 2166136261;
    for (let i = 0; i < token.length; i++) {
      h ^= token.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    const idx = Math.abs(h) % HASH_DIM;
    const sign = (h & 1) === 0 ? 1 : -1;
    vec[idx] = (vec[idx] ?? 0) + sign;
  }
  const norm = Math.sqrt(vec.reduce((sum, v) => sum + v * v, 0));
  if (norm > 0) {
    for (let i = 0; i < vec.length; i++) vec[i] = Math.round((vec[i]! / norm) * 10000) / 10000;
  }
  return vec;
}

export type EmbeddingResult = { model: string; vector: number[]; reason?: string };

export function validEmbedding(value: unknown): value is number[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > 65536 || !value.every(number => typeof number === 'number' && Number.isFinite(number))) return false;
  const squaredNorm = value.reduce((sum, number) => sum + number * number, 0);
  return squaredNorm > 0 && Number.isFinite(squaredNorm);
}

export async function embedText(
  text: string,
  options?: { ollamaUrl?: string; model?: string; timeoutMs?: number },
): Promise<EmbeddingResult> {
  let reason = '未启用向量模型，使用本地检索';
  if (options?.ollamaUrl && options?.model) {
    reason = '向量模型暂不可用，使用本地检索';
    try {
      const base = options.ollamaUrl.replace(/\/+$/u, '');
      const res = await fetch(`${base}/api/embed`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        signal: AbortSignal.timeout(options.timeoutMs ?? 4000),
        body: JSON.stringify({ model: options.model, input: text, truncate: false }),
      });
      if (res.ok) {
        const data = (await res.json()) as { model?: unknown; embeddings?: unknown };
        if (Array.isArray(data.embeddings) && data.embeddings.length === 1 && validEmbedding(data.embeddings[0]) && typeof data.model === 'string' && data.model.trim()) {
          return { model: `ollama-embed:${data.model.trim()}`, vector: data.embeddings[0] };
        }
        reason = '向量响应无效，使用本地检索';
      } else if ([405, 501].includes(res.status) || (res.status === 404 && !/application\/json/i.test(res.headers.get('content-type') ?? ''))) {
        // Only an explicitly unsupported endpoint triggers the older API, never a model or validation error.
        const legacy = await fetch(`${base}/api/embeddings`, {
          method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(options.timeoutMs ?? 4000),
          body: JSON.stringify({ model: options.model, prompt: text }),
        });
        if (legacy.ok) {
          const data = await legacy.json() as { embedding?: unknown };
          if (validEmbedding(data.embedding)) return { model: `ollama-legacy:${options.model}`, vector: data.embedding };
        }
      }
    } catch { /* fall back to local hash embedding */ }
  }
  return { model: 'local-hash-128', vector: localHashEmbedding(text), reason };
}

/** Return an exact passage near the best textual match, including matches near a long document's end. */
export function matchingExcerpt(content: string, query: string, maxChars = 280): string {
  const text = content.replace(/\r\n/gu, '\n');
  const lower = text.toLowerCase();
  const terms = [...new Set([query.trim().toLowerCase(), ...tokenize(query)])].filter(term => term.length >= 2).slice(0, 64);
  let bestStart = 0;
  let bestScore = -1;
  for (const term of terms) {
    let position = lower.indexOf(term);
    for (let match = 0; position >= 0 && match < 32; match++, position = lower.indexOf(term, position + term.length)) {
      const start = Math.max(0, position - Math.min(60, Math.floor(maxChars / 4)));
      const window = lower.slice(start, start + maxChars);
      const lineStart = lower.lastIndexOf('\n', position) + 1;
      const heading = /^\s*#+\s/u.test(lower.slice(lineStart, position + term.length));
      const score = terms.reduce((sum, token, i) => sum + (window.includes(token) ? i === 0 ? 4 : 1 : 0), heading ? 0 : 0.25);
      if (score > bestScore) { bestStart = start; bestScore = score; }
    }
  }
  return text.slice(bestStart, bestStart + maxChars).trim();
}

export function clipTextToBudget(text: string, tokenBudget: number): string {
  if (estimateTextTokens(text) <= tokenBudget) return text;
  let low = 0; let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (estimateTextTokens(text.slice(0, mid) + '…') <= tokenBudget) low = mid;
    else high = mid - 1;
  }
  return text.slice(0, low).trimEnd() + '…';
}

export function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length !== b.length || !validEmbedding(a) || !validEmbedding(b)) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const va = a[i]!;
    const vb = b[i]!;
    dot += va * vb;
    normA += va * va;
    normB += vb * vb;
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

export interface ExtractedGraphItem {
  entities: Array<{ name: string; entityType: KgEntityType; summary: string }>;
  relations: Array<{ from: string; to: string; relationType: string }>;
}

const ASSET_PATTERN = /\b(BTC|ETH|ZEC|SOL|USDT|FOMC|CPI|BLS|OKX)\b/gu;
const MODULE_PATTERN = /\b([A-Za-z0-9_-]+\.(?:ts|tsx|js|mjs|cjs|json|md|sql|ps1|py|java|ets))\b/gu;
const ERROR_PATTERN = /\b(ERR_[A-Z0-9_]+|EADDRINUSE|ENOENT|HTTP\s*[45]\d{2}|TypeError|SyntaxError)\b/gu;

export function extractGraphFromEntry(entry: BrainEntry): ExtractedGraphItem {
  const entityMap = new Map<string, { name: string; entityType: KgEntityType; summary: string }>();
  const relations: Array<{ from: string; to: string; relationType: string }> = [];

  const addEntity = (name: string, entityType: KgEntityType, summary: string) => {
    const clean = name.trim().slice(0, 120);
    if (clean.length < 2) return;
    if (!entityMap.has(clean)) entityMap.set(clean, { name: clean, entityType, summary });
  };

  let anchorName = entry.title.slice(0, 80);
  if (entry.scopeType === 'project') {
    anchorName = entry.scopeId.replace(/^project:/u, '');
    addEntity(anchorName, 'project', `项目 ${anchorName}`);
  } else if (entry.kind === 'lesson') {
    addEntity(anchorName, 'error_pattern', entry.content.slice(0, 160));
  } else {
    addEntity(anchorName, 'concept', entry.content.slice(0, 160));
  }

  for (const explicit of entry.entities) {
    addEntity(explicit, 'concept', `来自 ${entry.title}`);
    if (explicit !== anchorName) {
      relations.push({ from: anchorName, to: explicit, relationType: 'mentions' });
    }
  }

  const fullText = `${entry.title}\n${entry.content}`;
  for (const m of fullText.matchAll(ASSET_PATTERN)) {
    const asset = m[1]!;
    addEntity(asset, 'asset', `标的/宏观指标 ${asset}`);
    if (asset !== anchorName) {
      relations.push({ from: anchorName, to: asset, relationType: 'impacts' });
    }
  }

  for (const m of fullText.matchAll(MODULE_PATTERN)) {
    const mod = m[1]!;
    addEntity(mod, 'module', `代码/文档模块 ${mod}`);
    if (mod !== anchorName) {
      relations.push({
        from: anchorName,
        to: mod,
        relationType: entry.kind === 'lesson' ? 'fixed_in' : 'depends_on',
      });
    }
  }

  for (const m of fullText.matchAll(ERROR_PATTERN)) {
    const err = m[1]!;
    addEntity(err, 'error_pattern', `错误模式 ${err}`);
    if (err !== anchorName) {
      relations.push({ from: anchorName, to: err, relationType: 'caused_by' });
    }
  }

  return {
    entities: [...entityMap.values()].slice(0, 24),
    relations: relations.slice(0, 40),
  };
}
