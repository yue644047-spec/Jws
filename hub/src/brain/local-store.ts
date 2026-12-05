import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWrite } from '../atomic.ts';
import type {
  BrainChunk,
  BrainEntry,
  BrainEntryKind,
  BrainScopeType,
  BrainStats,
  BrainStorageBackend,
  IngestCursor,
  KgEntity,
  KgRelation,
} from './types.ts';

interface PersistedBrainState {
  version: 1;
  entries: BrainEntry[];
  chunks: BrainChunk[];
  entities: KgEntity[];
  relations: KgRelation[];
  cursors: Record<string, IngestCursor>;
}

/**
 * Zero-dependency local file storage backend implementing the exact same contract as MySqlBrainStore.
 * Used for unit tests and graceful fallback when JWS_MYSQL_URL is not configured.
 */
export class LocalBrainStore implements BrainStorageBackend {
  readonly backendKind = 'local' as const;
  private readonly filePath: string;
  private state: PersistedBrainState = {
    version: 1,
    entries: [],
    chunks: [],
    entities: [],
    relations: [],
    cursors: {},
  };

  constructor(dataDir: string) {
    const brainDir = join(dataDir, 'brain');
    mkdirSync(brainDir, { recursive: true });
    this.filePath = join(brainDir, 'local-brain.json');
  }

  async init(): Promise<void> {
    if (!existsSync(this.filePath)) return;
    let raw: string;
    try {
      raw = readFileSync(this.filePath, 'utf8');
    } catch (error) {
      throw new Error(`知识大脑本地数据无法读取：${this.filePath}（${error instanceof Error ? error.message : String(error)}）`);
    }
    if (raw.trim() === '') return;
    let parsed: Partial<PersistedBrainState>;
    try {
      parsed = JSON.parse(raw) as Partial<PersistedBrainState>;
    } catch (error) {
      // 损坏数据必须保留原文件并报错，禁止以空状态继续（否则后续写入会覆盖用户数据）。
      throw new Error(
        `知识大脑本地数据已损坏，已保留原文件未做任何写入：${this.filePath}（${error instanceof Error ? error.message : String(error)}）`,
      );
    }
    if (parsed.version !== 1) {
      throw new Error(`知识大脑本地数据版本不受支持（${String(parsed.version)}），已保留原文件：${this.filePath}`);
    }
    this.state = {
      version: 1,
      entries: Array.isArray(parsed.entries) ? parsed.entries : [],
      chunks: Array.isArray(parsed.chunks) ? parsed.chunks : [],
      entities: Array.isArray(parsed.entities) ? parsed.entities : [],
      relations: Array.isArray(parsed.relations) ? parsed.relations : [],
      cursors: parsed.cursors && typeof parsed.cursors === 'object' ? parsed.cursors : {},
    };
  }

  async dispose(): Promise<void> {}

  /** 读取磁盘上的最新状态；文件不存在或为空时返回空状态。损坏时抛错，绝不覆盖用户数据。 */
  private readDiskState(): PersistedBrainState {
    const empty: PersistedBrainState = { version: 1, entries: [], chunks: [], entities: [], relations: [], cursors: {} };
    if (!existsSync(this.filePath)) return empty;
    let raw: string;
    try {
      raw = readFileSync(this.filePath, 'utf8');
    } catch (error) {
      throw new Error(`知识大脑本地数据无法读取（${this.filePath}）：${error instanceof Error ? error.message : String(error)}`);
    }
    if (raw.trim() === '') return empty;
    let parsed: Partial<PersistedBrainState>;
    try {
      parsed = JSON.parse(raw) as Partial<PersistedBrainState>;
    } catch (error) {
      throw new Error(
        `知识大脑本地数据已损坏，已保留原文件未做任何写入（${this.filePath}）：${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (parsed.version !== 1) {
      throw new Error(`知识大脑本地数据版本不受支持（${String(parsed.version)}），已保留原文件：${this.filePath}`);
    }
    return {
      version: 1,
      entries: Array.isArray(parsed.entries) ? parsed.entries : [],
      chunks: Array.isArray(parsed.chunks) ? parsed.chunks : [],
      entities: Array.isArray(parsed.entities) ? parsed.entities : [],
      relations: Array.isArray(parsed.relations) ? parsed.relations : [],
      cursors: parsed.cursors && typeof parsed.cursors === 'object' ? parsed.cursors : {},
    };
  }

  /**
   * 以磁盘最新状态为基线应用本次增量变更，再整体写回。
   * 这样既不会用本实例的旧快照覆盖其他实例刚写入的数据，
   * 也不会把本实例刚删除的记录从磁盘旧快照里“复活”。
   */
  private persist(mutate: (state: PersistedBrainState) => void): void {
    const next = this.readDiskState();
    mutate(next);
    this.state = next;
    atomicWrite(this.filePath, JSON.stringify(next, null, 2) + '\n');
  }

  async upsertEntry(entry: BrainEntry): Promise<BrainEntry> {
    this.persist(state => {
      const idx = state.entries.findIndex(e => e.id === entry.id);
      if (idx >= 0) state.entries[idx] = structuredClone(entry);
      else state.entries.push(structuredClone(entry));
    });
    return entry;
  }

  async getEntry(id: string): Promise<BrainEntry | null> {
    const found = this.state.entries.find(e => e.id === id);
    return found ? structuredClone(found) : null;
  }

  async listEntries(filter?: {
    scopeType?: BrainScopeType;
    scopeId?: string;
    kind?: BrainEntryKind;
    status?: BrainEntry['status'];
    limit?: number;
    offset?: number;
  }): Promise<BrainEntry[]> {
    let rows = this.state.entries;
    if (filter?.scopeType) rows = rows.filter(e => e.scopeType === filter.scopeType);
    if (filter?.scopeId) rows = rows.filter(e => e.scopeId === filter.scopeId);
    if (filter?.kind) rows = rows.filter(e => e.kind === filter.kind);
    if (filter?.status) rows = rows.filter(e => e.status === filter.status);
    return structuredClone(
      [...rows].sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id))
        .slice(filter?.offset ?? 0, (filter?.offset ?? 0) + (filter?.limit ?? 500)),
    );
  }

  async deleteEntry(id: string): Promise<boolean> {
    let removed = false;
    this.persist(state => {
      const before = state.entries.length;
      state.entries = state.entries.filter(e => e.id !== id);
      state.chunks = state.chunks.filter(c => c.entryId !== id);
      removed = state.entries.length !== before;
    });
    return removed;
  }

  async replaceChunks(entryId: string, chunks: BrainChunk[]): Promise<void> {
    this.persist(state => {
      state.chunks = state.chunks.filter(c => c.entryId !== entryId);
      state.chunks.push(...structuredClone(chunks));
    });
  }

  async listChunksByScopes(scopes: Array<{ scopeType: BrainScopeType; scopeId: string }>, page?: { limit: number; offset?: number }): Promise<BrainChunk[]> {
    const allowed = new Set(scopes.map(s => `${s.scopeType}|${s.scopeId}`));
    const rows = this.state.chunks.filter(c => allowed.has(`${c.scopeType}|${c.scopeId}`))
      .sort((a, b) => a.entryId.localeCompare(b.entryId) || a.chunkIndex - b.chunkIndex || a.id.localeCompare(b.id));
    return structuredClone(page ? rows.slice(page.offset ?? 0, (page.offset ?? 0) + page.limit) : rows);
  }

  async removeEntryRelations(entryId: string): Promise<void> {
    this.persist(state => { state.relations = state.relations.filter(relation => relation.evidenceEntryId !== entryId || relation.relationType === 'promoted_to'); });
  }

  async upsertEntity(entity: KgEntity): Promise<KgEntity> {
    let result: KgEntity = entity;
    this.persist(state => {
      const existing = state.entities.find(
        e => e.scopeType === entity.scopeType && e.scopeId === entity.scopeId && e.entityType === entity.entityType && e.name === entity.name,
      );
      if (existing) {
        existing.aliases = [...new Set([...existing.aliases, ...entity.aliases])];
        if (entity.summary) existing.summary = entity.summary;
        existing.weight += 0.25;
        existing.updatedAt = entity.updatedAt;
        result = structuredClone(existing);
        return;
      }
      state.entities.push(structuredClone(entity));
    });
    return result;
  }

  async upsertRelation(relation: KgRelation): Promise<KgRelation> {
    let result: KgRelation = relation;
    this.persist(state => {
      const existing = state.relations.find(
        r =>
          r.scopeType === relation.scopeType &&
          r.scopeId === relation.scopeId &&
          r.fromEntityId === relation.fromEntityId &&
          r.toEntityId === relation.toEntityId &&
          r.relationType === relation.relationType,
      );
      if (existing) {
        existing.weight += 0.25;
        result = structuredClone(existing);
        return;
      }
      state.relations.push(structuredClone(relation));
    });
    return result;
  }

  async listEntities(filter?: { scopeType?: BrainScopeType; scopeId?: string }): Promise<KgEntity[]> {
    let rows = this.state.entities;
    if (filter?.scopeType) rows = rows.filter(e => e.scopeType === filter.scopeType);
    if (filter?.scopeId) rows = rows.filter(e => e.scopeId === filter.scopeId);
    return structuredClone([...rows].sort((a, b) => b.weight - a.weight || b.updatedAt - a.updatedAt));
  }

  async listRelations(filter?: { scopeType?: BrainScopeType; scopeId?: string }): Promise<KgRelation[]> {
    let rows = this.state.relations;
    if (filter?.scopeType) rows = rows.filter(r => r.scopeType === filter.scopeType);
    if (filter?.scopeId) rows = rows.filter(r => r.scopeId === filter.scopeId);
    return structuredClone([...rows].sort((a, b) => b.weight - a.weight || b.createdAt - a.createdAt));
  }

  async getCursor(sourcePath: string): Promise<IngestCursor | null> {
    return this.state.cursors[sourcePath] ? structuredClone(this.state.cursors[sourcePath]!) : null;
  }

  async saveCursor(cursor: IngestCursor): Promise<void> {
    this.persist(state => {
      state.cursors[cursor.sourcePath] = structuredClone(cursor);
    });
  }

  async incrementHit(entryIds: string[], at: number): Promise<void> {
    const set = new Set(entryIds);
    this.persist(state => {
      for (const e of state.entries) {
        if (set.has(e.id)) {
          e.hitCount++;
          e.lastUsedAt = at;
        }
      }
    });
  }

  async stats(): Promise<BrainStats> {
    const active = this.state.entries.filter(e => e.status === 'active');
    const projects = new Set<string>();
    const domains = new Set<string>();
    const byScope = { global: 0, domain: 0, project: 0 };
    for (const e of active) {
      byScope[e.scopeType]++;
      if (e.scopeType === 'project') projects.add(e.scopeId);
      if (e.scopeType === 'domain') domains.add(e.scopeId);
    }
    return {
      backend: 'local',
      totalEntries: active.length,
      totalChunks: this.state.chunks.length,
      totalEntities: this.state.entities.length,
      totalRelations: this.state.relations.length,
      byScope,
      projects: [...projects].sort(),
      domains: [...domains].sort(),
    };
  }
}
