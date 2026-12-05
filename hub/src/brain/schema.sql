-- Jws v2 Knowledge Brain (MySQL 8+ / 9+ Schema)
-- Charset: utf8mb4_0900_ai_ci, supports Chinese ngram FULLTEXT + RAG chunks + Knowledge Graph

CREATE TABLE IF NOT EXISTS brain_entries (
  id CHAR(36) NOT NULL PRIMARY KEY,
  scope_type ENUM('global', 'domain', 'project') NOT NULL,
  scope_id VARCHAR(128) NOT NULL,
  kind ENUM('fact', 'lesson', 'preference', 'knowledge', 'episode', 'entity') NOT NULL,
  title VARCHAR(255) NOT NULL,
  content LONGTEXT NOT NULL,
  tags_json JSON NOT NULL,
  entities_json JSON NOT NULL,
  confidence DECIMAL(4, 3) NOT NULL DEFAULT 0.700,
  hit_count INT NOT NULL DEFAULT 0,
  origin_scope VARCHAR(128) NULL,
  source_refs_json JSON NOT NULL,
  status ENUM('active', 'superseded', 'archived') NOT NULL DEFAULT 'active',
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  last_used_at BIGINT NULL,
  INDEX idx_scope_kind (scope_type, scope_id, kind, status, updated_at),
  FULLTEXT INDEX ft_title_content (title, content) WITH PARSER ngram
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS brain_chunks (
  id CHAR(36) NOT NULL PRIMARY KEY,
  entry_id CHAR(36) NOT NULL,
  scope_type ENUM('global', 'domain', 'project') NOT NULL,
  scope_id VARCHAR(128) NOT NULL,
  chunk_index INT NOT NULL,
  chunk_text TEXT NOT NULL,
  token_count INT NOT NULL,
  content_hash CHAR(64) NOT NULL,
  embedding_model VARCHAR(64) NOT NULL,
  embedding_json JSON NOT NULL,
  created_at BIGINT NOT NULL,
  UNIQUE KEY uk_entry_chunk (entry_id, chunk_index),
  INDEX idx_chunk_scope (scope_type, scope_id),
  FULLTEXT INDEX ft_chunk (chunk_text) WITH PARSER ngram,
  CONSTRAINT fk_chunk_entry FOREIGN KEY (entry_id) REFERENCES brain_entries(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS kg_entities (
  id CHAR(36) NOT NULL PRIMARY KEY,
  scope_type ENUM('global', 'domain', 'project') NOT NULL,
  scope_id VARCHAR(128) NOT NULL,
  entity_type ENUM('project', 'module', 'person', 'document', 'asset', 'event', 'concept', 'error_pattern') NOT NULL,
  name VARCHAR(191) NOT NULL,
  aliases_json JSON NOT NULL,
  summary TEXT NOT NULL,
  weight FLOAT NOT NULL DEFAULT 1.0,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  UNIQUE KEY uk_scope_entity (scope_type, scope_id, entity_type, name),
  INDEX idx_entity_name (name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS kg_relations (
  id CHAR(36) NOT NULL PRIMARY KEY,
  scope_type ENUM('global', 'domain', 'project') NOT NULL,
  scope_id VARCHAR(128) NOT NULL,
  from_entity_id CHAR(36) NOT NULL,
  to_entity_id CHAR(36) NOT NULL,
  relation_type VARCHAR(64) NOT NULL,
  evidence_entry_id CHAR(36) NOT NULL,
  weight FLOAT NOT NULL DEFAULT 1.0,
  created_at BIGINT NOT NULL,
  INDEX idx_from (from_entity_id, relation_type),
  INDEX idx_to (to_entity_id, relation_type),
  INDEX idx_rel_scope (scope_type, scope_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS brain_ingest_cursors (
  source_path VARCHAR(512) NOT NULL PRIMARY KEY,
  source_type VARCHAR(32) NOT NULL,
  file_hash CHAR(64) NOT NULL,
  last_mtime BIGINT NOT NULL,
  processed_at BIGINT NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS traffic_ledger (
  id CHAR(36) NOT NULL PRIMARY KEY,
  at BIGINT NOT NULL,
  provider VARCHAR(32) NOT NULL,
  model VARCHAR(128) NOT NULL,
  domain_id VARCHAR(64) NOT NULL,
  project_id VARCHAR(128) NULL,
  thread_id VARCHAR(64) NULL,
  prompt_tokens INT NOT NULL,
  completion_tokens INT NOT NULL,
  total_tokens INT NOT NULL,
  duration_ms INT NOT NULL,
  status VARCHAR(32) NOT NULL,
  error_text VARCHAR(255) NULL,
  INDEX idx_traffic_at (at),
  INDEX idx_traffic_thread (thread_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
