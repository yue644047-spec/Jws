import type { KnowledgeBrainService } from '../../hub/src/brain/service.ts';
import type { BrainEntry, BrainStats, RecallRequest, RecallResult, RememberInput } from '../../hub/src/brain/types.ts';

/**
 * 工作台对知识大脑的最小依赖面。
 *
 * 同进程启动 Hub 时直接复用 Hub 的 KnowledgeBrainService 实例；
 * 独立 Hub 已占用端口时改用 RemoteBrainClient，通过受鉴权本机接口读写，
 * 避免工作台再建一个实例去覆盖 hub/data/brain/local-brain.json。
 */
export type BrainLike = Pick<KnowledgeBrainService, 'recall' | 'remember' | 'promoteLesson'>;

export interface RemoteBrainOptions {
  origin: string;
  token: string;
  timeoutMs?: number;
}

/** 通过独立 Hub 的受鉴权本机接口访问知识大脑。 */
export class RemoteBrainClient implements BrainLike {
  private readonly origin: string;
  private readonly token: string;
  private readonly timeoutMs: number;

  constructor(options: RemoteBrainOptions) {
    this.origin = options.origin.replace(/\/+$/u, '');
    this.token = options.token;
    this.timeoutMs = options.timeoutMs ?? 15_000;
  }

  private async request<T>(path: string, init: { method: 'GET' | 'POST'; payload?: unknown }): Promise<T> {
    const res = await fetch(this.origin + path, {
      method: init.method,
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${this.token}`,
      },
      ...(init.payload === undefined ? {} : { body: JSON.stringify(init.payload) }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) {
      throw new Error(`独立 Hub 知识大脑接口 ${path} 返回 HTTP ${String(res.status)}`);
    }
    return (await res.json()) as T;
  }

  async recall(req: RecallRequest): Promise<RecallResult> {
    return await this.request<RecallResult>('/api/brain/recall', { method: 'POST', payload: req });
  }

  async remember(input: RememberInput): Promise<BrainEntry> {
    // Hub 的 /api/brain/entries 只接受白名单字段，这里显式映射，避免把本地专用字段透传过去。
    return await this.request<BrainEntry>('/api/brain/entries', {
      method: 'POST',
      payload: {
        scopeType: input.scopeType,
        ...(input.scopeId ? { scopeId: input.scopeId } : {}),
        kind: input.kind,
        title: input.title,
        content: input.content,
        ...(input.tags ? { tags: input.tags } : {}),
        ...(input.entities ? { entities: input.entities } : {}),
      },
    });
  }

  async promoteLesson(
    entryId: string,
    targetScopeType: 'global' | 'domain',
    targetScopeId?: string,
    generalized?: { title?: string; content?: string },
  ): Promise<BrainEntry> {
    return await this.request<BrainEntry>('/api/brain/promote', {
      method: 'POST',
      payload: {
        entryId,
        targetScopeType,
        ...(targetScopeId ? { targetScopeId } : {}),
        ...(generalized?.title ? { title: generalized.title } : {}),
        ...(generalized?.content ? { content: generalized.content } : {}),
      },
    });
  }

  async stats(): Promise<BrainStats> {
    return await this.request<BrainStats>('/api/brain/stats', { method: 'GET' });
  }
}
