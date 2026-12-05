export type BrainScopeType = 'global' | 'domain' | 'project';

export type BrainEntryKind =
  | 'fact'
  | 'lesson'
  | 'preference'
  | 'knowledge'
  | 'episode'
  | 'entity';

export type BrainSourceType =
  | 'item'
  | 'assistant'
  | 'crypto'
  | 'studio'
  | 'kernel'
  | 'note'
  | 'manual';

export interface BrainSourceRef {
  sourceType: BrainSourceType;
  path: string;
  recordId?: string;
  at: number;
}

export interface BrainEntry {
  id: string;
  scopeType: BrainScopeType;
  scopeId: string;
  kind: BrainEntryKind;
  title: string;
  content: string;
  tags: string[];
  entities: string[];
  confidence: number;
  hitCount: number;
  originScope?: string;
  sourceRefs: BrainSourceRef[];
  status: 'active' | 'superseded' | 'archived';
  createdAt: number;
  updatedAt: number;
  lastUsedAt: number | null;
}

export interface BrainChunk {
  id: string;
  entryId: string;
  scopeType: BrainScopeType;
  scopeId: string;
  chunkIndex: number;
  chunkText: string;
  tokenCount: number;
  contentHash: string;
  embeddingModel: string;
  embedding: number[];
  createdAt: number;
}

export type KgEntityType =
  | 'project'
  | 'module'
  | 'person'
  | 'document'
  | 'asset'
  | 'event'
  | 'concept'
  | 'error_pattern';

export interface KgEntity {
  id: string;
  scopeType: BrainScopeType;
  scopeId: string;
  entityType: KgEntityType;
  name: string;
  aliases: string[];
  summary: string;
  weight: number;
  createdAt: number;
  updatedAt: number;
}

export interface KgRelation {
  id: string;
  scopeType: BrainScopeType;
  scopeId: string;
  fromEntityId: string;
  toEntityId: string;
  relationType: string;
  evidenceEntryId: string;
  weight: number;
  createdAt: number;
}

export interface IngestCursor {
  sourcePath: string;
  sourceType: BrainSourceType;
  fileHash: string;
  lastMtime: number;
  processedAt: number;
}

export interface RememberInput {
  scopeType: BrainScopeType;
  scopeId?: string;
  kind: BrainEntryKind;
  title: string;
  content: string;
  tags?: string[];
  entities?: string[];
  confidence?: number;
  originScope?: string;
  sourceRefs?: BrainSourceRef[];
  /** Importers may refresh one complete source document without merging other files. */
  replaceSource?: boolean;
}

export interface BrainCitation {
  entryId: string;
  title: string;
  scopeType: BrainScopeType;
  scopeId: string;
  quote: string;
  entryUpdatedAt: number;
  contentHash: string;
  chunkId?: string;
  chunkIndex?: number;
  sourceRefs: BrainSourceRef[];
}

export interface RecallRequest {
  query: string;
  projectId?: string;
  domainId?: string;
  crossProjects?: string[];
  graphHops?: 0 | 1 | 2;
  tokenBudget?: number;
  limitPerLayer?: number;
}

export interface RecallHit {
  entry: BrainEntry;
  score: number;
  matchedBy: Array<'rag' | 'keyword' | 'graph'>;
  snippet: string;
  citation?: BrainCitation;
}

export interface RecallResult {
  query: string;
  global: RecallHit[];
  domain: RecallHit[];
  project: RecallHit[];
  graphContext: Array<{
    from: string;
    relation: string;
    to: string;
    scope: string;
  }>;
  contextText: string;
  estimatedTokens: number;
  retrieval?: {
    mode: 'semantic' | 'local'; embeddingModel: string; embeddingDimensions: number;
    reason?: string; scannedEntries: number; scannedChunks: number; skippedIncompatible: number;
  };
}

export interface GraphSubgraph {
  entities: KgEntity[];
  relations: KgRelation[];
}

export interface BrainStats {
  backend: 'mysql' | 'local';
  totalEntries: number;
  totalChunks: number;
  totalEntities: number;
  totalRelations: number;
  byScope: {
    global: number;
    domain: number;
    project: number;
  };
  projects: string[];
  domains: string[];
}

export interface BrainStorageBackend {
  readonly backendKind: 'mysql' | 'local';
  init(): Promise<void>;
  dispose(): Promise<void>;
  upsertEntry(entry: BrainEntry): Promise<BrainEntry>;
  getEntry(id: string): Promise<BrainEntry | null>;
  listEntries(filter?: {
    scopeType?: BrainScopeType;
    scopeId?: string;
    kind?: BrainEntryKind;
    status?: BrainEntry['status'];
    limit?: number;
    offset?: number;
  }): Promise<BrainEntry[]>;
  deleteEntry(id: string): Promise<boolean>;
  replaceChunks(entryId: string, chunks: BrainChunk[]): Promise<void>;
  listChunksByScopes(scopes: Array<{ scopeType: BrainScopeType; scopeId: string }>, page?: { limit: number; offset?: number }): Promise<BrainChunk[]>;
  upsertEntity(entity: KgEntity): Promise<KgEntity>;
  upsertRelation(relation: KgRelation): Promise<KgRelation>;
  removeEntryRelations(entryId: string): Promise<void>;
  listEntities(filter?: { scopeType?: BrainScopeType; scopeId?: string }): Promise<KgEntity[]>;
  listRelations(filter?: { scopeType?: BrainScopeType; scopeId?: string }): Promise<KgRelation[]>;
  getCursor(sourcePath: string): Promise<IngestCursor | null>;
  saveCursor(cursor: IngestCursor): Promise<void>;
  incrementHit(entryIds: string[], at: number): Promise<void>;
  stats(): Promise<BrainStats>;
}
