import { readFileSync } from 'node:fs';
import { join } from 'node:path';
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

interface MysqlPoolLike {
  query(sql: string, params?: unknown[]): Promise<[unknown, unknown]>;
  end(): Promise<void>;
}

function parseJsonField<T>(val: unknown, fallback: T): T {
  if (val === null || val === undefined) return fallback;
  if (typeof val === 'string') {
    try { return JSON.parse(val) as T; } catch { return fallback; }
  }
  return val as T;
}

function rowToEntry(r: Record<string, unknown>): BrainEntry {
  return {
    id: String(r.id),
    scopeType: r.scope_type as BrainScopeType,
    scopeId: String(r.scope_id),
    kind: r.kind as BrainEntryKind,
    title: String(r.title),
    content: String(r.content),
    tags: parseJsonField<string[]>(r.tags_json, []),
    entities: parseJsonField<string[]>(r.entities_json, []),
    confidence: Number(r.confidence ?? 0.7),
    hitCount: Number(r.hit_count ?? 0),
    originScope: typeof r.origin_scope === 'string' ? r.origin_scope : undefined,
    sourceRefs: parseJsonField(r.source_refs_json, []),
    status: (r.status as BrainEntry['status']) ?? 'active',
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
    lastUsedAt: r.last_used_at === null || r.last_used_at === undefined ? null : Number(r.last_used_at),
  };
}

function rowToChunk(r: Record<string, unknown>): BrainChunk {
  return {
    id: String(r.id),
    entryId: String(r.entry_id),
    scopeType: r.scope_type as BrainScopeType,
    scopeId: String(r.scope_id),
    chunkIndex: Number(r.chunk_index),
    chunkText: String(r.chunk_text),
    tokenCount: Number(r.token_count),
    contentHash: String(r.content_hash),
    embeddingModel: String(r.embedding_model),
    embedding: parseJsonField<number[]>(r.embedding_json, []),
    createdAt: Number(r.created_at),
  };
}

function rowToEntity(r: Record<string, unknown>): KgEntity {
  return {
    id: String(r.id),
    scopeType: r.scope_type as BrainScopeType,
    scopeId: String(r.scope_id),
    entityType: r.entity_type as KgEntity['entityType'],
    name: String(r.name),
    aliases: parseJsonField<string[]>(r.aliases_json, []),
    summary: String(r.summary ?? ''),
    weight: Number(r.weight ?? 1),
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
  };
}

function rowToRelation(r: Record<string, unknown>): KgRelation {
  return {
    id: String(r.id),
    scopeType: r.scope_type as BrainScopeType,
    scopeId: String(r.scope_id),
    fromEntityId: String(r.from_entity_id),
    toEntityId: String(r.to_entity_id),
    relationType: String(r.relation_type),
    evidenceEntryId: String(r.evidence_entry_id),
    weight: Number(r.weight ?? 1),
    createdAt: Number(r.created_at),
  };
}

/**
 * MySQL 8+ storage adapter for the Jws Knowledge Brain.
 * Dynamically loads `mysql2/promise` so environments without MySQL configured remain zero-dependency.
 */
export class MySqlBrainStore implements BrainStorageBackend {
  readonly backendKind = 'mysql' as const;
  private readonly url: string;
  private pool: MysqlPoolLike | null = null;

  constructor(mysqlUrl: string) {
    this.url = mysqlUrl;
  }

  private getPool(): MysqlPoolLike {
    if (!this.pool) throw new Error('MySqlBrainStore 尚未初始化，请先调用 init()');
    return this.pool;
  }

  async init(): Promise<void> {
    if (this.pool) return;
    let mysql: { createPool: (uri: string) => MysqlPoolLike };
    try {
      const modName = 'mysql2/promise';
      mysql = (await import(modName)) as { createPool: (uri: string) => MysqlPoolLike };
    } catch {
      throw new Error('缺少 mysql2 依赖，请在 Jws 目录执行 pnpm add mysql2 后再启用 MySQL 存储');
    }

    const parsed = new URL(this.url);
    const dbName = parsed.pathname.replace(/^\/+/u, '') || 'jws_brain';
    const baseUrl = new URL(this.url);
    baseUrl.pathname = '/';
    const bootstrapPool = mysql.createPool(baseUrl.toString());
    try {
      if (!/^[A-Za-z0-9_]{1,64}$/u.test(dbName)) {
        throw new Error('MySQL 数据库名称不合法');
      }
      await bootstrapPool.query(`CREATE DATABASE IF NOT EXISTS \`${dbName}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`);
    } finally {
      await bootstrapPool.end();
    }

    this.pool = mysql.createPool(this.url);
    const schemaSql = readFileSync(join(import.meta.dirname, 'schema.sql'), 'utf8');
    const statements = schemaSql
      .split(/;\s*(?:\r?\n|$)/u)
      .map(s => s.replace(/^\s*--.*$/gmu, '').trim())
      .filter(Boolean);
    for (const stmt of statements) {
      await this.pool.query(stmt);
    }
  }

  async dispose(): Promise<void> {
    if (this.pool) {
      const p = this.pool;
      this.pool = null;
      await p.end();
    }
  }

  async upsertEntry(entry: BrainEntry): Promise<BrainEntry> {
    await this.getPool().query(
      `INSERT INTO brain_entries
        (id, scope_type, scope_id, kind, title, content, tags_json, entities_json, confidence, hit_count, origin_scope, source_refs_json, status, created_at, updated_at, last_used_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
        title = VALUES(title),
        content = VALUES(content),
        tags_json = VALUES(tags_json),
        entities_json = VALUES(entities_json),
        confidence = VALUES(confidence),
        hit_count = VALUES(hit_count),
        origin_scope = VALUES(origin_scope),
        source_refs_json = VALUES(source_refs_json),
        status = VALUES(status),
        updated_at = VALUES(updated_at),
        last_used_at = VALUES(last_used_at)`,
      [
        entry.id,
        entry.scopeType,
        entry.scopeId,
        entry.kind,
        entry.title,
        entry.content,
        JSON.stringify(entry.tags),
        JSON.stringify(entry.entities),
        entry.confidence,
        entry.hitCount,
        entry.originScope ?? null,
        JSON.stringify(entry.sourceRefs),
        entry.status,
        entry.createdAt,
        entry.updatedAt,
        entry.lastUsedAt,
      ],
    );
    return entry;
  }

  async getEntry(id: string): Promise<BrainEntry | null> {
    const [rows] = await this.getPool().query('SELECT * FROM brain_entries WHERE id = ? LIMIT 1', [id]);
    const list = rows as Record<string, unknown>[];
    return list[0] ? rowToEntry(list[0]) : null;
  }

  async listEntries(filter?: {
    scopeType?: BrainScopeType;
    scopeId?: string;
    kind?: BrainEntryKind;
    status?: BrainEntry['status'];
    limit?: number;
    offset?: number;
  }): Promise<BrainEntry[]> {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (filter?.scopeType) { clauses.push('scope_type = ?'); params.push(filter.scopeType); }
    if (filter?.scopeId) { clauses.push('scope_id = ?'); params.push(filter.scopeId); }
    if (filter?.kind) { clauses.push('kind = ?'); params.push(filter.kind); }
    if (filter?.status) { clauses.push('status = ?'); params.push(filter.status); }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = Math.max(1, Math.min(2000, filter?.limit ?? 500));
    const [rows] = await this.getPool().query(
      `SELECT * FROM brain_entries ${where} ORDER BY updated_at DESC, id ASC LIMIT ? OFFSET ?`,
      [...params, limit, Math.max(0, Math.floor(filter?.offset ?? 0))],
    );
    return (rows as Record<string, unknown>[]).map(rowToEntry);
  }

  async deleteEntry(id: string): Promise<boolean> {
    const [res] = await this.getPool().query('DELETE FROM brain_entries WHERE id = ?', [id]);
    return Number((res as { affectedRows?: number })?.affectedRows ?? 0) > 0;
  }

  async replaceChunks(entryId: string, chunks: BrainChunk[]): Promise<void> {
    await this.getPool().query('DELETE FROM brain_chunks WHERE entry_id = ?', [entryId]);
    for (const c of chunks) {
      await this.getPool().query(
        `INSERT INTO brain_chunks
          (id, entry_id, scope_type, scope_id, chunk_index, chunk_text, token_count, content_hash, embedding_model, embedding_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          c.id,
          c.entryId,
          c.scopeType,
          c.scopeId,
          c.chunkIndex,
          c.chunkText,
          c.tokenCount,
          c.contentHash,
          c.embeddingModel,
          JSON.stringify(c.embedding),
          c.createdAt,
        ],
      );
    }
  }

  async listChunksByScopes(scopes: Array<{ scopeType: BrainScopeType; scopeId: string }>, page?: { limit: number; offset?: number }): Promise<BrainChunk[]> {
    if (scopes.length === 0) return [];
    const conditions = scopes.map(() => '(scope_type = ? AND scope_id = ?)').join(' OR ');
    const params: unknown[] = [];
    for (const s of scopes) {
      params.push(s.scopeType, s.scopeId);
    }
    const [rows] = await this.getPool().query(
      `SELECT * FROM brain_chunks WHERE ${conditions} ORDER BY entry_id ASC, chunk_index ASC, id ASC${page ? ' LIMIT ? OFFSET ?' : ''}`,
      page ? [...params, Math.max(1, Math.min(2000, page.limit)), Math.max(0, Math.floor(page.offset ?? 0))] : params,
    );
    return (rows as Record<string, unknown>[]).map(rowToChunk);
  }

  async upsertEntity(entity: KgEntity): Promise<KgEntity> {
    const [existingRows] = await this.getPool().query(
      'SELECT * FROM kg_entities WHERE scope_type = ? AND scope_id = ? AND entity_type = ? AND name = ? LIMIT 1',
      [entity.scopeType, entity.scopeId, entity.entityType, entity.name],
    );
    const existing = (existingRows as Record<string, unknown>[])[0];
    if (existing) {
      const mergedAliases = [...new Set([...parseJsonField<string[]>(existing.aliases_json, []), ...entity.aliases])];
      const nextWeight = Number(existing.weight ?? 1) + 0.25;
      await this.getPool().query(
        'UPDATE kg_entities SET aliases_json = ?, summary = ?, weight = ?, updated_at = ? WHERE id = ?',
        [JSON.stringify(mergedAliases), entity.summary || String(existing.summary ?? ''), nextWeight, entity.updatedAt, String(existing.id)],
      );
      return {
        ...rowToEntity(existing),
        aliases: mergedAliases,
        summary: entity.summary || String(existing.summary ?? ''),
        weight: nextWeight,
        updatedAt: entity.updatedAt,
      };
    }

    await this.getPool().query(
      `INSERT INTO kg_entities (id, scope_type, scope_id, entity_type, name, aliases_json, summary, weight, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        entity.id,
        entity.scopeType,
        entity.scopeId,
        entity.entityType,
        entity.name,
        JSON.stringify(entity.aliases),
        entity.summary,
        entity.weight,
        entity.createdAt,
        entity.updatedAt,
      ],
    );
    return entity;
  }

  async removeEntryRelations(entryId: string): Promise<void> {
    await this.getPool().query("DELETE FROM kg_relations WHERE evidence_entry_id = ? AND relation_type <> 'promoted_to'", [entryId]);
  }

  async upsertRelation(relation: KgRelation): Promise<KgRelation> {
    const [existingRows] = await this.getPool().query(
      'SELECT * FROM kg_relations WHERE scope_type = ? AND scope_id = ? AND from_entity_id = ? AND to_entity_id = ? AND relation_type = ? LIMIT 1',
      [relation.scopeType, relation.scopeId, relation.fromEntityId, relation.toEntityId, relation.relationType],
    );
    const existing = (existingRows as Record<string, unknown>[])[0];
    if (existing) {
      const nextWeight = Number(existing.weight ?? 1) + 0.25;
      await this.getPool().query('UPDATE kg_relations SET weight = ? WHERE id = ?', [nextWeight, String(existing.id)]);
      return { ...rowToRelation(existing), weight: nextWeight };
    }
    await this.getPool().query(
      `INSERT INTO kg_relations (id, scope_type, scope_id, from_entity_id, to_entity_id, relation_type, evidence_entry_id, weight, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        relation.id,
        relation.scopeType,
        relation.scopeId,
        relation.fromEntityId,
        relation.toEntityId,
        relation.relationType,
        relation.evidenceEntryId,
        relation.weight,
        relation.createdAt,
      ],
    );
    return relation;
  }

  async listEntities(filter?: { scopeType?: BrainScopeType; scopeId?: string }): Promise<KgEntity[]> {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (filter?.scopeType) { clauses.push('scope_type = ?'); params.push(filter.scopeType); }
    if (filter?.scopeId) { clauses.push('scope_id = ?'); params.push(filter.scopeId); }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const [rows] = await this.getPool().query(`SELECT * FROM kg_entities ${where} ORDER BY weight DESC, updated_at DESC LIMIT 1000`, params);
    return (rows as Record<string, unknown>[]).map(rowToEntity);
  }

  async listRelations(filter?: { scopeType?: BrainScopeType; scopeId?: string }): Promise<KgRelation[]> {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (filter?.scopeType) { clauses.push('scope_type = ?'); params.push(filter.scopeType); }
    if (filter?.scopeId) { clauses.push('scope_id = ?'); params.push(filter.scopeId); }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const [rows] = await this.getPool().query(`SELECT * FROM kg_relations ${where} ORDER BY weight DESC, created_at DESC LIMIT 2000`, params);
    return (rows as Record<string, unknown>[]).map(rowToRelation);
  }

  async getCursor(sourcePath: string): Promise<IngestCursor | null> {
    const [rows] = await this.getPool().query('SELECT * FROM brain_ingest_cursors WHERE source_path = ? LIMIT 1', [sourcePath]);
    const r = (rows as Record<string, unknown>[])[0];
    if (!r) return null;
    return {
      sourcePath: String(r.source_path),
      sourceType: r.source_type as IngestCursor['sourceType'],
      fileHash: String(r.file_hash),
      lastMtime: Number(r.last_mtime),
      processedAt: Number(r.processed_at),
    };
  }

  async saveCursor(cursor: IngestCursor): Promise<void> {
    await this.getPool().query(
      `INSERT INTO brain_ingest_cursors (source_path, source_type, file_hash, last_mtime, processed_at)
       VALUES (?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE file_hash = VALUES(file_hash), last_mtime = VALUES(last_mtime), processed_at = VALUES(processed_at)`,
      [cursor.sourcePath, cursor.sourceType, cursor.fileHash, cursor.lastMtime, cursor.processedAt],
    );
  }

  async incrementHit(entryIds: string[], at: number): Promise<void> {
    if (entryIds.length === 0) return;
    const placeholders = entryIds.map(() => '?').join(',');
    await this.getPool().query(
      `UPDATE brain_entries SET hit_count = hit_count + 1, last_used_at = ? WHERE id IN (${placeholders})`,
      [at, ...entryIds],
    );
  }

  async stats(): Promise<BrainStats> {
    const entries = await this.listEntries({ status: 'active', limit: 2000 });
    const [chunkRows] = await this.getPool().query('SELECT COUNT(*) AS cnt FROM brain_chunks');
    const [entRows] = await this.getPool().query('SELECT COUNT(*) AS cnt FROM kg_entities');
    const [relRows] = await this.getPool().query('SELECT COUNT(*) AS cnt FROM kg_relations');

    const projects = new Set<string>();
    const domains = new Set<string>();
    const byScope = { global: 0, domain: 0, project: 0 };
    for (const e of entries) {
      byScope[e.scopeType]++;
      if (e.scopeType === 'project') projects.add(e.scopeId);
      if (e.scopeType === 'domain') domains.add(e.scopeId);
    }

    return {
      backend: 'mysql',
      totalEntries: entries.length,
      totalChunks: Number((chunkRows as Array<{ cnt?: number }>)[0]?.cnt ?? 0),
      totalEntities: Number((entRows as Array<{ cnt?: number }>)[0]?.cnt ?? 0),
      totalRelations: Number((relRows as Array<{ cnt?: number }>)[0]?.cnt ?? 0),
      byScope,
      projects: [...projects].sort(),
      domains: [...domains].sort(),
    };
  }
}
