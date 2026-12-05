import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWrite } from '../atomic.ts';
import { LocalBrainStore } from './local-store.ts';
import { MySqlBrainStore } from './mysql-store.ts';
import {
  chunkText,
  clipTextToBudget,
  cosineSimilarity,
  embedText,
  estimateTextTokens,
  extractGraphFromEntry,
  hashContent,
  matchingExcerpt,
  tokenize,
  validEmbedding,
} from './rag.ts';
import type {
  BrainChunk,
  BrainCitation,
  BrainEntry,
  BrainScopeType,
  BrainStats,
  BrainStorageBackend,
  GraphSubgraph,
  KgEntity,
  KgRelation,
  RecallHit,
  RecallRequest,
  RecallResult,
  RememberInput,
} from './types.ts';

export interface KnowledgeBrainOptions {
  dataDir: string;
  mysqlUrl?: string;
  ollamaUrl?: string;
  embeddingModel?: string;
  clock?: () => number;
  mirrorMarkdown?: boolean;
}

function normalizeScopeId(scopeType: BrainScopeType, rawScopeId?: string): string {
  if (scopeType === 'global') return 'global';
  const clean = (rawScopeId ?? '').trim().replace(/[^\w.\-\u4e00-\u9fff]/gu, '_').slice(0, 100);
  if (!clean) throw new Error(`${scopeType} 作用域必须提供有效的 scopeId`);
  return clean;
}

async function collectPages<T>(read: (offset: number) => Promise<T[]>): Promise<T[]> {
  const rows: T[] = [];
  for (let offset = 0; ; offset += 500) {
    const page = await read(offset);
    rows.push(...page);
    if (page.length < 500) return rows;
  }
}

const sourceKey = (ref: BrainEntry['sourceRefs'][number]) => JSON.stringify([ref.sourceType, ref.path, ref.recordId ?? null]);

export class KnowledgeBrainService {
  private readonly options: KnowledgeBrainOptions;
  private readonly clock: () => number;
  private readonly mirrorRoot: string;
  private backend: BrainStorageBackend;
  private initialized = false;

  constructor(options: KnowledgeBrainOptions, customBackend?: BrainStorageBackend) {
    this.options = options;
    this.clock = options.clock ?? Date.now;
    this.mirrorRoot = join(options.dataDir, 'brain', 'mirror');
    if (customBackend) {
      this.backend = customBackend;
    } else if (options.mysqlUrl) {
      this.backend = new MySqlBrainStore(options.mysqlUrl);
    } else {
      this.backend = new LocalBrainStore(options.dataDir);
    }
  }

  async init(): Promise<{ backend: 'mysql' | 'local'; fallbackReason?: string }> {
    if (this.initialized) return { backend: this.backend.backendKind };
    try {
      await this.backend.init();
      this.initialized = true;
      return { backend: this.backend.backendKind };
    } catch (error) {
      if (this.backend.backendKind === 'mysql') {
        const reason = error instanceof Error ? error.message : String(error);
        this.backend = new LocalBrainStore(this.options.dataDir);
        await this.backend.init();
        this.initialized = true;
        return { backend: 'local', fallbackReason: reason };
      }
      throw error;
    }
  }

  async dispose(): Promise<void> {
    await this.backend.dispose();
  }

  get storage(): BrainStorageBackend {
    return this.backend;
  }

  private async ensureInit(): Promise<void> {
    if (!this.initialized) await this.init();
  }

  async remember(input: RememberInput): Promise<BrainEntry> {
    await this.ensureInit();
    const now = this.clock();
    const scopeId = normalizeScopeId(input.scopeType, input.scopeId);
    const title = input.title.trim().slice(0, 240);
    const content = input.content.trim();
    if (!title || !content) throw new Error('知识条目必须包含标题和正文');

    // Deduplicate within same scope + kind + title
    const existingList = await collectPages(offset => this.backend.listEntries({
      scopeType: input.scopeType,
      scopeId,
      kind: input.kind,
      status: 'active',
      limit: 500,
      offset,
    }));
    if (input.replaceSource && input.sourceRefs?.length !== 1) throw new Error('刷新来源时必须指定一份完整来源');
    const matchesSource = (ref: BrainEntry['sourceRefs'][number]) => input.sourceRefs?.some(source => source.sourceType === ref.sourceType && source.path === ref.path) ?? false;
    // Legacy prefix-based deduplication could join different files. Detach this file before refreshing it.
    if (input.replaceSource) for (const entry of existingList) if (entry.sourceRefs.some(matchesSource) && entry.sourceRefs.some(ref => !matchesSource(ref))) {
      await this.backend.upsertEntry({ ...entry, sourceRefs: entry.sourceRefs.filter(ref => !matchesSource(ref)), updatedAt: now });
    }
    const existing = input.replaceSource
      ? existingList.find(entry => entry.sourceRefs.length > 0 && entry.sourceRefs.every(matchesSource))
      : existingList.find(entry => entry.title.toLowerCase() === title.toLowerCase() && entry.content === content);
    const mergedRefs = [...new Map([...(existing?.sourceRefs ?? []), ...(input.sourceRefs ?? [])].map(ref => [sourceKey(ref), ref])).values()].slice(-20);

    const entry: BrainEntry = existing
      ? {
          ...existing,
          title: input.replaceSource ? title : existing.title,
          content,
          tags: [...new Set([...existing.tags, ...(input.tags ?? [])])].slice(0, 16),
          entities: [...new Set([...existing.entities, ...(input.entities ?? [])])].slice(0, 20),
          confidence: Math.min(1, Math.max(existing.confidence, input.confidence ?? existing.confidence) + 0.05),
          sourceRefs: input.replaceSource ? input.sourceRefs! : mergedRefs,
          updatedAt: now,
        }
      : {
          id: randomUUID(),
          scopeType: input.scopeType,
          scopeId,
          kind: input.kind,
          title,
          content,
          tags: [...new Set(input.tags ?? [])].slice(0, 16),
          entities: [...new Set(input.entities ?? [])].slice(0, 20),
          confidence: Math.max(0.1, Math.min(1, input.confidence ?? 0.7)),
          hitCount: 0,
          originScope: input.originScope,
          sourceRefs: (input.sourceRefs ?? []).slice(-20),
          status: 'active',
          createdAt: now,
          updatedAt: now,
          lastUsedAt: null,
        };

    await this.backend.upsertEntry(entry);

    // RAG chunking & embedding
    const textChunks = chunkText(`${entry.title}\n${entry.content}`);
    const chunks: BrainChunk[] = [];
    let modelAvailable = true;
    for (let i = 0; i < textChunks.length; i++) {
      const text = textChunks[i]!;
      const emb = await embedText(text, modelAvailable ? {
        ollamaUrl: this.options.ollamaUrl,
        model: this.options.embeddingModel,
      } : undefined);
      if (emb.model === 'local-hash-128') modelAvailable = false;
      chunks.push({
        id: randomUUID(),
        entryId: entry.id,
        scopeType: entry.scopeType,
        scopeId: entry.scopeId,
        chunkIndex: i,
        chunkText: text,
        tokenCount: estimateTextTokens(text),
        contentHash: hashContent(text),
        embeddingModel: emb.model,
        embedding: emb.vector,
        createdAt: now,
      });
    }
    await this.backend.replaceChunks(entry.id, chunks);

    // Knowledge Graph extraction
    if (existing && (existing.title !== entry.title || existing.content !== entry.content || JSON.stringify(existing.entities) !== JSON.stringify(entry.entities))) {
      await this.backend.removeEntryRelations(entry.id);
    }
    const extracted = extractGraphFromEntry(entry);
    const persistedEntities = new Map<string, KgEntity>();
    for (const item of extracted.entities) {
      const saved = await this.backend.upsertEntity({
        id: randomUUID(),
        scopeType: entry.scopeType,
        scopeId: entry.scopeId,
        entityType: item.entityType,
        name: item.name,
        aliases: [],
        summary: item.summary,
        weight: 1,
        createdAt: now,
        updatedAt: now,
      });
      persistedEntities.set(item.name, saved);
    }

    for (const rel of extracted.relations) {
      const fromEnt = persistedEntities.get(rel.from);
      const toEnt = persistedEntities.get(rel.to);
      if (!fromEnt || !toEnt || fromEnt.id === toEnt.id) continue;
      await this.backend.upsertRelation({
        id: randomUUID(),
        scopeType: entry.scopeType,
        scopeId: entry.scopeId,
        fromEntityId: fromEnt.id,
        toEntityId: toEnt.id,
        relationType: rel.relationType,
        evidenceEntryId: entry.id,
        weight: 1,
        createdAt: now,
      });
    }

    if (this.options.mirrorMarkdown !== false) {
      await this.exportScopeMirror(entry.scopeType, entry.scopeId);
    }
    return entry;
  }

  /**
   * Promote a project-specific lesson into domain or global shared memory,
   * while recording a `promoted_to` edge in the Knowledge Graph for provenance.
   */
  async promoteLesson(
    entryId: string,
    targetScopeType: 'global' | 'domain',
    targetScopeId?: string,
    generalized?: { title?: string; content?: string },
  ): Promise<BrainEntry> {
    await this.ensureInit();
    const source = await this.backend.getEntry(entryId);
    if (!source) throw new Error('待升格的知识条目不存在');

    const promoted = await this.remember({
      scopeType: targetScopeType,
      scopeId: targetScopeType === 'global' ? 'global' : targetScopeId,
      kind: 'lesson',
      title: generalized?.title?.trim() || source.title,
      content: generalized?.content?.trim() || source.content,
      tags: [...new Set([...source.tags, 'promoted'])],
      entities: source.entities,
      confidence: Math.min(1, Math.max(0.8, source.confidence + 0.1)),
      originScope: `${source.scopeType}:${source.scopeId}`,
      sourceRefs: source.sourceRefs,
    });

    const now = this.clock();
    const fromEnt = await this.backend.upsertEntity({
      id: randomUUID(),
      scopeType: 'global',
      scopeId: 'global',
      entityType: 'project',
      name: source.scopeId,
      aliases: [],
      summary: `来源作用域 ${source.scopeType}:${source.scopeId}`,
      weight: 1,
      createdAt: now,
      updatedAt: now,
    });
    const toEnt = await this.backend.upsertEntity({
      id: randomUUID(),
      scopeType: 'global',
      scopeId: 'global',
      entityType: 'error_pattern',
      name: promoted.title.slice(0, 120),
      aliases: [],
      summary: promoted.content.slice(0, 180),
      weight: 1.5,
      createdAt: now,
      updatedAt: now,
    });
    await this.backend.upsertRelation({
      id: randomUUID(),
      scopeType: 'global',
      scopeId: 'global',
      fromEntityId: fromEnt.id,
      toEntityId: toEnt.id,
      relationType: 'promoted_to',
      evidenceEntryId: promoted.id,
      weight: 1.5,
      createdAt: now,
    });

    return promoted;
  }

  /**
   * Scoped 3-way GraphRAG recall:
   * 1. RAG vector cosine similarity on chunks
   * 2. Keyword/token match on title + content + tags
   * 3. 1~2 hop Knowledge Graph expansion from matched seed entities
   * Strictly isolated across projects unless `crossProjects` is explicitly requested.
   */
  async recall(req: RecallRequest): Promise<RecallResult> {
    await this.ensureInit();
    const query = req.query.trim();
    if (!query || query.length > 8000) throw new Error('检索内容需为 1–8000 个字符');
    const limitPerLayer = Math.max(1, Math.min(12, Number.isFinite(req.limitPerLayer) ? Math.floor(req.limitPerLayer!) : 4));
    const tokenBudget = Math.max(300, Math.min(20000, Number.isFinite(req.tokenBudget) ? Math.floor(req.tokenBudget!) : 2400));
    const hops = req.graphHops ?? 1;

    const scopes: Array<{ scopeType: BrainScopeType; scopeId: string }> = [
      { scopeType: 'global', scopeId: 'global' },
    ];
    if (req.domainId) {
      scopes.push({ scopeType: 'domain', scopeId: normalizeScopeId('domain', req.domainId) });
    }
    if (req.projectId) {
      scopes.push({ scopeType: 'project', scopeId: normalizeScopeId('project', req.projectId) });
    }
    for (const extraProj of req.crossProjects ?? []) {
      const norm = normalizeScopeId('project', extraProj);
      if (!scopes.some(s => s.scopeType === 'project' && s.scopeId === norm)) {
        scopes.push({ scopeType: 'project', scopeId: norm });
      }
    }

    const allEntries: BrainEntry[] = [];
    for (const s of scopes) {
      const rows = await collectPages(offset => this.backend.listEntries({
        scopeType: s.scopeType,
        scopeId: s.scopeId,
        status: 'active',
        limit: 500,
        offset,
      }));
      allEntries.push(...rows);
    }

    const entryById = new Map(allEntries.map(e => [e.id, e]));
    const chunks = await collectPages(offset => this.backend.listChunksByScopes(scopes, { limit: 500, offset }));
    const queryTokens = tokenize(query);
    const queryEmb = await embedText(query, {
      ollamaUrl: this.options.ollamaUrl,
      model: this.options.embeddingModel,
    });

    // Score map per entry
    const citationFor = (entry: BrainEntry, quote: string, chunk?: BrainChunk): BrainCitation => ({
      entryId: entry.id, title: entry.title, scopeType: entry.scopeType, scopeId: entry.scopeId, quote,
      contentHash: hashContent(entry.content), entryUpdatedAt: entry.updatedAt, sourceRefs: structuredClone(entry.sourceRefs),
      ...(chunk ? { chunkId: chunk.id, chunkIndex: chunk.chunkIndex } : {}),
    });
    const scoreMap = new Map<string, { score: number; matchedBy: Set<'rag' | 'keyword' | 'graph'>; citation: BrainCitation }>();
    const bump = (entryId: string, delta: number, via: 'rag' | 'keyword' | 'graph', citation?: BrainCitation) => {
      const entry = entryById.get(entryId);
      if (!entry) return;
      const cur = scoreMap.get(entryId) ?? { score: 0, matchedBy: new Set(), citation: citationFor(entry, matchingExcerpt(entry.content, query)) };
      cur.score += delta;
      cur.matchedBy.add(via);
      if (citation) cur.citation = citation;
      scoreMap.set(entryId, cur);
    };

    // Way 1: RAG chunk cosine similarity
    const chunkScores: Array<{ chunk: BrainChunk; sim: number }> = [];
    let skippedIncompatible = 0;
    for (const c of chunks) {
      if (!entryById.has(c.entryId)) continue;
      if (!validEmbedding(c.embedding) || c.embeddingModel !== queryEmb.model || c.embedding.length !== queryEmb.vector.length) { skippedIncompatible++; continue; }
      const entry = entryById.get(c.entryId)!;
      const document = `${entry.title}\n${entry.content}`.replace(/\r\n/gu, '\n').trim();
      if (typeof c.chunkText !== 'string' || c.contentHash !== hashContent(c.chunkText) || !document.includes(c.chunkText)) continue;
      const sim = cosineSimilarity(queryEmb.vector, c.embedding);
      if (sim > 0.12) chunkScores.push({ chunk: c, sim });
    }
    chunkScores.sort((a, b) => b.sim - a.sim);
    const bestChunks = [...new Map(chunkScores.slice().reverse().map(item => [item.chunk.entryId, item])).values()].sort((a, b) => b.sim - a.sim);
    for (let i = 0; i < Math.min(30, bestChunks.length); i++) {
      const item = bestChunks[i]!;
      const entry = entryById.get(item.chunk.entryId)!;
      const body = item.chunk.chunkIndex === 0 && item.chunk.chunkText.startsWith(entry.title + '\n') ? item.chunk.chunkText.slice(entry.title.length + 1) : item.chunk.chunkText;
      bump(entry.id, (1 / (15 + i)) * 20 + item.sim * 4, 'rag', citationFor(entry, matchingExcerpt(body, query), item.chunk));
    }

    // Way 2: Exact / tokenized keyword match
    const qLower = query.toLowerCase();
    for (const entry of allEntries) {
      const titleL = entry.title.toLowerCase();
      const bodyL = entry.content.toLowerCase();
      const tagsL = entry.tags.map(t => t.toLowerCase());
      let kwScore = 0;
      if (qLower.length >= 2 && titleL.includes(qLower)) kwScore += 5;
      if (qLower.length >= 2 && bodyL.includes(qLower)) kwScore += 2;
      for (const tok of queryTokens) {
        if (titleL.includes(tok)) kwScore += 2.5;
        if (tagsL.some(t => t.includes(tok))) kwScore += 2.0;
        if (bodyL.includes(tok)) kwScore += 1.0;
      }
      if (kwScore > 0) {
        const quote = matchingExcerpt(entry.content, query);
        const current = scoreMap.get(entry.id);
        const passageScore = (text: string) => queryTokens.reduce((score, token) => score + (text.toLowerCase().includes(token) ? 1 : 0),
          qLower.length >= 2 && text.toLowerCase().includes(qLower) ? 4 : 0);
        bump(entry.id, kwScore, 'keyword', !current || passageScore(quote) > passageScore(current.citation.quote) ? citationFor(entry, quote) : undefined);
      }
    }

    // Way 3: Knowledge Graph 1~2 hop expansion
    const graphContext: RecallResult['graphContext'] = [];
    if (hops > 0) {
      const entities: KgEntity[] = [];
      const relations: KgRelation[] = [];
      for (const s of scopes) {
        entities.push(...(await this.backend.listEntities(s)));
        relations.push(...(await this.backend.listRelations(s)));
      }
      const entityById = new Map(entities.map(e => [e.id, e]));
      const seedIds = new Set<string>();
      for (const ent of entities) {
        const nameL = ent.name.toLowerCase();
        if (
          (qLower.length >= 2 && nameL.includes(qLower)) ||
          queryTokens.some(tok => nameL.includes(tok))
        ) {
          seedIds.add(ent.id);
        }
      }

      let frontier = new Set(seedIds);
      const visited = new Set(seedIds);
      for (let hop = 0; hop < hops && frontier.size > 0; hop++) {
        const nextFrontier = new Set<string>();
        for (const rel of relations) {
          if (!entryById.has(rel.evidenceEntryId)) continue;
          const hitFrom = frontier.has(rel.fromEntityId);
          const hitTo = frontier.has(rel.toEntityId);
          if (!hitFrom && !hitTo) continue;
          const fromE = entityById.get(rel.fromEntityId);
          const toE = entityById.get(rel.toEntityId);
          if (fromE && toE) {
            graphContext.push({
              from: fromE.name,
              relation: rel.relationType,
              to: toE.name,
              scope: `${rel.scopeType}:${rel.scopeId}`,
            });
          }
          bump(rel.evidenceEntryId, (hop === 0 ? 2.4 : 1.2) * Math.min(2, rel.weight), 'graph');
          if (hitFrom && !visited.has(rel.toEntityId)) {
            visited.add(rel.toEntityId);
            nextFrontier.add(rel.toEntityId);
          }
          if (hitTo && !visited.has(rel.fromEntityId)) {
            visited.add(rel.fromEntityId);
            nextFrontier.add(rel.fromEntityId);
          }
        }
        frontier = nextFrontier;
      }
    }

    // Apply confidence & layer priority (project > domain > global)
    const buildLayer = (scopeType: BrainScopeType): RecallHit[] => {
      const hits: RecallHit[] = [];
      for (const [id, info] of scoreMap.entries()) {
        const entry = entryById.get(id);
        if (!entry || entry.scopeType !== scopeType) continue;
        const finalScore = Math.round(info.score * (0.6 + 0.4 * entry.confidence) * 100) / 100;
        hits.push({
          entry,
          score: finalScore,
          matchedBy: [...info.matchedBy],
          snippet: info.citation.quote,
          citation: info.citation,
        });
      }
      hits.sort((a, b) => b.score - a.score || b.entry.updatedAt - a.entry.updatedAt);
      return hits.slice(0, limitPerLayer);
    };

    const project = buildLayer('project');
    const domain = buildLayer('domain');
    const global = buildLayer('global');

    // Assemble budgeted context text
    const sections: string[] = [];
    let usedTokens = 0;
    const appendSection = (heading: string, hits: RecallHit[], maxShare: number) => {
      if (hits.length === 0) return;
      const cap = Math.floor(tokenBudget * maxShare);
      const lines: string[] = [heading];
      let sectionTokens = estimateTextTokens(heading);
      for (const h of hits) {
        const line = `- [${h.entry.kind}] ${h.entry.title}：${h.snippet.replace(/\s+/gu, ' ')}`;
        const t = estimateTextTokens(line);
        if (sectionTokens + t > cap && lines.length > 1) break;
        lines.push(line);
        sectionTokens += t;
      }
      if (lines.length > 1) {
        sections.push(lines.join('\n'));
        usedTokens += sectionTokens;
      }
    };

    appendSection('【共同记忆与全局偏好 (global)】', global, 0.25);
    appendSection(`【领域知识 (${req.domainId ?? 'domain'})】`, domain, 0.30);
    appendSection(`【项目专属上下文 (${req.projectId ?? 'project'})】`, project, 0.40);

    const uniqueGraph = graphContext.slice(0, 10);
    if (uniqueGraph.length > 0 && usedTokens < tokenBudget) {
      const gLines = ['【知识图谱关联脉络】', ...uniqueGraph.map(g => `- ${g.from} --(${g.relation})--> ${g.to} [${g.scope}]`)];
      sections.push(gLines.join('\n'));
    }

    const hitIds = [...project, ...domain, ...global].map(h => h.entry.id);
    if (hitIds.length > 0) {
      await this.backend.incrementHit(hitIds, this.clock());
    }

    const contextText = clipTextToBudget(sections.join('\n\n'), tokenBudget);
    return {
      query,
      global,
      domain,
      project,
      graphContext: uniqueGraph,
      contextText,
      estimatedTokens: estimateTextTokens(contextText),
      retrieval: { mode: queryEmb.model === 'local-hash-128' ? 'local' : 'semantic', embeddingModel: queryEmb.model,
        embeddingDimensions: queryEmb.vector.length, ...(queryEmb.reason ? { reason: queryEmb.reason } : {}),
        scannedEntries: allEntries.length, scannedChunks: chunks.length, skippedIncompatible },
    };
  }

  async getGraph(filter?: { scopeType?: BrainScopeType; scopeId?: string }): Promise<GraphSubgraph> {
    await this.ensureInit();
    const active = await collectPages(offset => this.backend.listEntries({ ...filter, status: 'active', limit: 500, offset }));
    const activeIds = new Set(active.map(entry => entry.id));
    const relations = (await this.backend.listRelations(filter)).filter(relation => activeIds.has(relation.evidenceEntryId));
    const referenced = new Set(relations.flatMap(relation => [relation.fromEntityId, relation.toEntityId]));
    const currentDescriptions = new Map(active.slice().reverse().flatMap(entry => extractGraphFromEntry(entry).entities.map(entity =>
      [JSON.stringify([entry.scopeType, entry.scopeId, entity.entityType, entity.name]), entity.summary] as const)));
    const entities = (await this.backend.listEntities(filter)).filter(entity => referenced.has(entity.id) || currentDescriptions.has(JSON.stringify([entity.scopeType, entity.scopeId, entity.entityType, entity.name])))
      .map(entity => ({ ...entity, summary: currentDescriptions.get(JSON.stringify([entity.scopeType, entity.scopeId, entity.entityType, entity.name])) ?? '' }));
    return { entities, relations };
  }

  /** Keep excluded source history on disk, but prevent it from participating in recall or source previews. */
  async archiveSource(path: string): Promise<void> {
    await this.ensureInit();
    const entries = await collectPages(offset => this.backend.listEntries({ status: 'active', limit: 500, offset }));
    for (const entry of entries) if (entry.sourceRefs.some(ref => ref.path === path)) {
      await this.backend.upsertEntry({ ...entry, status: 'archived', updatedAt: this.clock() });
    }
  }

  async stats(): Promise<BrainStats> {
    await this.ensureInit();
    return await this.backend.stats();
  }

  private async exportScopeMirror(scopeType: BrainScopeType, scopeId: string): Promise<void> {
    try {
      const entries = await this.backend.listEntries({ scopeType, scopeId, status: 'active', limit: 300 });
      const subDir = scopeType === 'global'
        ? join(this.mirrorRoot, 'global')
        : scopeType === 'domain'
          ? join(this.mirrorRoot, 'domains')
          : join(this.mirrorRoot, 'projects');
      mkdirSync(subDir, { recursive: true });
      const fileName = scopeType === 'global' ? 'shared-memory.md' : `${scopeId}.md`;
      const md = [
        `# 知识大脑镜像 · ${scopeType}:${scopeId}`,
        '',
        `> 自动同步自 ${this.backend.backendKind.toUpperCase()} 知识库（共 ${entries.length} 条活跃记录）`,
        '',
        ...entries.map(e => [
          `## [${e.kind}] ${e.title}`,
          `- 置信度: ${e.confidence.toFixed(2)} | 命中: ${e.hitCount}${e.originScope ? ` | 升格来源: ${e.originScope}` : ''}`,
          e.tags.length ? `- 标签: ${e.tags.join(', ')}` : '',
          '',
          e.content,
          '',
        ].filter(Boolean).join('\n')),
      ].join('\n');
      atomicWrite(join(subDir, fileName), md + '\n');
    } catch { /* mirror export is best-effort */ }
  }
}
