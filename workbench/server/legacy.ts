import { existsSync, readFileSync } from 'node:fs';
import { basename, join, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export interface LegacyProject {
  id: string;
  name: string;
  template?: string;
  workspacePath?: string | null;
  spaceId?: string | null;
  archived?: boolean;
  sessionIds?: string[];
  updatedAt?: number;
}

export interface LegacySpace {
  id: string;
  name: string;
  description?: string;
}

export interface LegacyAgent {
  id: string;
  name: string;
  preset?: string;
  module?: string;
  prompt?: string;
  projectId?: string | null;
  enabled?: boolean;
}

export interface LegacyNote {
  id: string;
  title: string;
  content: string;
  folder?: string | null;
  kind?: string | null;
  tags: string[];
  projectId?: string | null;
  spaceId?: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface LegacyTodo {
  id: string;
  text: string;
  done: boolean;
  date?: string | null;
  due?: string | null;
  projectId?: string | null;
  createdAt: number;
  completedAt?: number | null;
}

export interface LegacySessionDigest {
  id: string;
  title: string;
  cwd: string;
  start: number;
  date: string;
  tags: string[];
  hasDigest: boolean;
}

export interface LegacyOverview {
  available: boolean;
  counts: {
    notes: number;
    todos: number;
    openTodos: number;
    projects: number;
    spaces: number;
    agents: number;
    sessions: number;
  };
  projects: LegacyProject[];
  spaces: LegacySpace[];
  agents: LegacyAgent[];
}

function readJsonTable<T>(db: DatabaseSync, table: string): T[] {
  try {
    const exists = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(table);
    if (!exists) return [];
    const rows = db.prepare(`SELECT value FROM "${table}"`).all() as Array<{ value: string }>;
    const out: T[] = [];
    for (const row of rows) {
      try {
        out.push(JSON.parse(row.value) as T);
      } catch {
        /* skip malformed entry */
      }
    }
    return out;
  } catch {
    return [];
  }
}

function withBrainDb<T>(dshHome: string, fallback: T, fn: (db: DatabaseSync) => T): T {
  const dbPath = join(dshHome, 'storages', 'brain.sqlite');
  if (!existsSync(dbPath)) return fallback;
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    return fn(db);
  } catch {
    return fallback;
  } finally {
    try {
      db?.close();
    } catch {
      /* ignore close error */
    }
  }
}

function resolveDigestMarkdownPath(dshHome: string, date: string, rawMd: string | undefined): string | null {
  if (!rawMd || !/^\d{4}-\d{2}-\d{2}$/u.test(date)) return null;
  const name = basename(rawMd.replaceAll('\\', '/'));
  if (!name || !name.endsWith('.md')) return null;
  const mdRoot = resolve(dshHome, 'session-digests', 'md');
  const candidate = resolve(mdRoot, date, name);
  if (!candidate.startsWith(mdRoot + sep)) return null;
  return existsSync(candidate) ? candidate : null;
}

function readSessionIndex(dshHome: string): Array<LegacySessionDigest & { mdPath: string | null }> {
  const indexPath = join(dshHome, 'session-digests', 'index.jsonl');
  if (!existsSync(indexPath)) return [];
  const map = new Map<string, LegacySessionDigest & { mdPath: string | null }>();
  try {
    const raw = readFileSync(indexPath, 'utf8');
    for (const line of raw.split(/\r?\n/u)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const rec = JSON.parse(trimmed) as {
          id?: unknown;
          title?: unknown;
          cwd?: unknown;
          start?: unknown;
          date?: unknown;
          md?: unknown;
          tags?: unknown;
        };
        if (typeof rec.id !== 'string' || !rec.id) continue;
        const date = typeof rec.date === 'string' ? rec.date : '';
        const mdPath = resolveDigestMarkdownPath(dshHome, date, typeof rec.md === 'string' ? rec.md : undefined);
        map.set(rec.id, {
          id: rec.id,
          title: typeof rec.title === 'string' && rec.title.trim() ? rec.title : rec.id,
          cwd: typeof rec.cwd === 'string' ? rec.cwd : '',
          start: typeof rec.start === 'number' ? rec.start : 0,
          date,
          tags: Array.isArray(rec.tags) ? rec.tags.filter((t): t is string => typeof t === 'string') : [],
          hasDigest: mdPath !== null,
          mdPath,
        });
      } catch {
        /* skip malformed index row */
      }
    }
  } catch {
    return [];
  }
  return [...map.values()].sort((a, b) => b.start - a.start);
}

export function getLegacyOverview(dshHome: string): LegacyOverview {
  const sessions = readSessionIndex(dshHome);
  const empty: LegacyOverview = {
    available: sessions.length > 0,
    counts: { notes: 0, todos: 0, openTodos: 0, projects: 0, spaces: 0, agents: 0, sessions: sessions.length },
    projects: [],
    spaces: [],
    agents: [],
  };

  return withBrainDb(dshHome, empty, db => {
    const notes = readJsonTable<LegacyNote>(db, 'u_brain_notes');
    const todos = readJsonTable<LegacyTodo>(db, 'u_brain_todos');
    const projects = readJsonTable<LegacyProject>(db, 'u_brain_projects')
      .filter(p => !p.archived)
      .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
    const spaces = readJsonTable<LegacySpace>(db, 'u_brain_spaces');
    const agents = readJsonTable<LegacyAgent>(db, 'u_brain_agents');
    return {
      available: true,
      counts: {
        notes: notes.length,
        todos: todos.length,
        openTodos: todos.filter(t => !t.done).length,
        projects: projects.length,
        spaces: spaces.length,
        agents: agents.length,
        sessions: sessions.length,
      },
      projects,
      spaces,
      agents,
    };
  });
}

export function listLegacyNotes(
  dshHome: string,
  params: { q?: string; projectId?: string; limit?: number; offset?: number } = {},
): { total: number; notes: LegacyNote[] } {
  const limit = Math.min(Math.max(params.limit ?? 60, 1), 200);
  const offset = Math.max(params.offset ?? 0, 0);
  const q = params.q?.trim().toLowerCase() ?? '';
  const projectId = params.projectId?.trim() ?? '';

  return withBrainDb(dshHome, { total: 0, notes: [] }, db => {
    let rows = readJsonTable<LegacyNote>(db, 'u_brain_notes');
    if (projectId) rows = rows.filter(n => n.projectId === projectId);
    if (q) {
      rows = rows.filter(n =>
        [n.title, n.content, ...(Array.isArray(n.tags) ? n.tags : [])]
          .filter(Boolean)
          .join('\n')
          .toLowerCase()
          .includes(q),
      );
    }
    rows.sort((a, b) => (b.updatedAt ?? b.createdAt ?? 0) - (a.updatedAt ?? a.createdAt ?? 0));
    return { total: rows.length, notes: rows.slice(offset, offset + limit) };
  });
}

export function listLegacyTodos(
  dshHome: string,
  params: { q?: string; done?: string; projectId?: string; limit?: number } = {},
): { total: number; todos: LegacyTodo[] } {
  const limit = Math.min(Math.max(params.limit ?? 100, 1), 300);
  const q = params.q?.trim().toLowerCase() ?? '';
  const projectId = params.projectId?.trim() ?? '';

  return withBrainDb(dshHome, { total: 0, todos: [] }, db => {
    let rows = readJsonTable<LegacyTodo>(db, 'u_brain_todos');
    if (params.done === 'true') rows = rows.filter(t => t.done);
    else if (params.done === 'false') rows = rows.filter(t => !t.done);
    if (projectId) rows = rows.filter(t => t.projectId === projectId);
    if (q) rows = rows.filter(t => t.text.toLowerCase().includes(q));
    rows.sort((a, b) => Number(a.done) - Number(b.done) || (b.createdAt ?? 0) - (a.createdAt ?? 0));
    return { total: rows.length, todos: rows.slice(0, limit) };
  });
}

export function listLegacySessions(
  dshHome: string,
  params: { q?: string; limit?: number } = {},
): { total: number; sessions: LegacySessionDigest[] } {
  const limit = Math.min(Math.max(params.limit ?? 80, 1), 200);
  const q = params.q?.trim().toLowerCase() ?? '';
  let rows = readSessionIndex(dshHome);
  if (q) {
    rows = rows.filter(s => [s.title, s.cwd, ...s.tags].join('\n').toLowerCase().includes(q));
  }
  return {
    total: rows.length,
    sessions: rows.slice(0, limit).map(({ mdPath: _, ...rest }) => rest),
  };
}

export function readLegacySessionDigest(
  dshHome: string,
  sessionId: string,
): { id: string; title: string; cwd: string; date: string; content: string } | null {
  const entry = readSessionIndex(dshHome).find(s => s.id === sessionId);
  if (!entry) return null;
  const content = entry.mdPath ? readFileSync(entry.mdPath, 'utf8') : '该历史会话暂无摘要 Markdown（原始会话位于 data/kernel-home/sessions）。';
  return {
    id: entry.id,
    title: entry.title,
    cwd: entry.cwd,
    date: entry.date,
    content,
  };
}
