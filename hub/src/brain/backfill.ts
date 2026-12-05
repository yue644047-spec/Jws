import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { hashContent } from './rag.ts';
import { analyzeMessage } from '../signals.ts';
import type { Item } from '../store.ts';
import type { KnowledgeBrainService } from './service.ts';
import type { BrainScopeType, BrainSourceType } from './types.ts';

export interface BackfillOptions {
  jwsRoot: string;
  hubDataDir: string;
  kernelHomeDir?: string;
  maxFilesPerSource?: number;
}

export interface BackfillSummary {
  scanned: number;
  ingested: number;
  skippedUnchanged: number;
  errors: string[];
  bySource: Record<string, number>;
  deferred: number;
  skippedSensitive: number;
}

function listFiles(dir: string, exts: string[]): string[] {
  if (!existsSync(dir)) return [];
  const results: string[] = [];
  const walk = (current: string, depth: number) => {
    if (depth > 3) return;
    let entries;
    try { entries = readdirSync(current, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      const full = join(current, ent.name);
      if (ent.isDirectory()) {
        if (ent.name.startsWith('.') || ent.name === 'node_modules') continue;
        walk(full, depth + 1);
      } else if (ent.isFile() && exts.some(ext => ent.name.toLowerCase().endsWith(ext))) {
        results.push(full);
      }
    }
  };
  walk(dir, 0);
  return results;
}

function markdownBody(raw: string): string {
  return raw.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/u, '').replace(/<!-- jws-record-v1:[A-Za-z0-9+/=]+ -->\s*$/u, '').trim();
}

const heading = (text: string, fallback: string) => text.split(/\r?\n/u).find(line => /^#+\s/u.test(line))?.replace(/^#+\s*/u, '').trim() || fallback;

/**
 * Idempotent historical backfill from Jws's 7 existing data stores into the scoped Knowledge Brain.
 */
export async function runBrainBackfill(
  brain: KnowledgeBrainService,
  options: BackfillOptions,
): Promise<BackfillSummary> {
  await brain.init();
  const maxPerSource = options.maxFilesPerSource ?? 120;
  if (!Number.isSafeInteger(maxPerSource) || maxPerSource < 1 || maxPerSource > 1000) throw new Error('每批来源文件数需为 1–1000');
  const summary: BackfillSummary = {
    scanned: 0,
    ingested: 0,
    skippedUnchanged: 0,
    errors: [],
    bySource: {},
    deferred: 0,
    skippedSensitive: 0,
  };
  const processedBySource = new Map<string, number>();

  const bumpSource = (key: string) => {
    summary.bySource[key] = (summary.bySource[key] ?? 0) + 1;
  };

  const processFile = async (
    filePath: string,
    sourceType: BrainSourceType,
    handler: (raw: string, mtime: number) => Promise<void | false>,
  ) => {
    summary.scanned++;
    try {
      const st = statSync(filePath);
      if (st.size === 0) return;
      if (st.size > 2 * 1024 * 1024) { summary.errors.push(filePath + ': 超过 2 MiB，本次未导入'); return; }
      const raw = readFileSync(filePath, 'utf8');
      // A one-time refresh repairs imports previously clipped to the beginning of each document.
      const fileHash = hashContent('jws-backfill-full-v2\0' + raw);
      const cursor = await brain.storage.getCursor(filePath);
      if (cursor && cursor.fileHash === fileHash) {
        summary.skippedUnchanged++;
        return;
      }
      const processed = processedBySource.get(sourceType) ?? 0;
      if (processed >= maxPerSource) { summary.deferred++; return; }
      processedBySource.set(sourceType, processed + 1);
      const included = await handler(raw, st.mtimeMs);
      if (included === false) await brain.archiveSource(filePath);
      await brain.storage.saveCursor({
        sourcePath: filePath,
        sourceType,
        fileHash,
        lastMtime: st.mtimeMs,
        processedAt: Date.now(),
      });
      if (included === false) { summary.skippedSensitive++; return; }
      summary.ingested++;
      bumpSource(sourceType);
    } catch (error) {
      summary.errors.push(`${filePath}: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  // 1. Legacy runtime/memory.json -> migrate existing fact/person/project entries
  const runtimeMemoryFile = join(options.hubDataDir, 'runtime', 'memory.json');
  if (existsSync(runtimeMemoryFile)) {
    await processFile(runtimeMemoryFile, 'manual', async (raw, mtime) => {
      const parsed = JSON.parse(raw) as { entries?: Array<{ kind?: string; subject?: string; text?: string; tags?: string[] }> };
      for (const e of parsed.entries ?? []) {
        if (!e.subject || !e.text) continue;
        const scopeType: BrainScopeType = e.kind === 'project' ? 'project' : 'global';
        const scopeId = e.kind === 'project' ? e.subject : 'global';
        await brain.remember({
          scopeType,
          scopeId,
          kind: e.kind === 'person' ? 'entity' : 'fact',
          title: e.subject,
          content: e.text,
          tags: e.tags ?? [],
          sourceRefs: [{ sourceType: 'manual', path: runtimeMemoryFile, at: mtime }],
        });
      }
    });
  }

  // 2. Studio threads -> project:<projectName> + extract review lessons
  const studioThreadsFile = join(options.hubDataDir, 'studio', 'threads.json');
  if (existsSync(studioThreadsFile)) {
    await processFile(studioThreadsFile, 'studio', async (raw, mtime) => {
      const threads = JSON.parse(raw) as Array<{
        id?: string;
        projectName?: string;
        title?: string;
        cwd?: string;
        messages?: Array<{ actor?: string; text?: string; decision?: string }>;
      }>;
      if (!Array.isArray(threads)) return;
      for (const t of threads) {
        const proj = t.projectName?.trim() || (t.cwd ? basename(t.cwd) : 'Jws');
        const reviews = (t.messages ?? []).filter(m => m.decision === 'REWORK' && m.text);
        for (const rev of reviews.slice(-2)) {
          await brain.remember({
            scopeType: 'project',
            scopeId: proj,
            kind: 'lesson',
            title: `${t.title ?? proj} · 验收返工教训`,
            content: (rev.text ?? '').slice(0, 1200),
            tags: ['rework', rev.actor ?? 'review'],
            sourceRefs: [{ sourceType: 'studio', path: studioThreadsFile, recordId: t.id, at: mtime }],
          });
        }
        if (t.title) {
          const summaryText = (t.messages ?? [])
            .slice(-3)
            .map(m => `${m.actor ?? 'User'}: ${(m.text ?? '').slice(0, 220)}`)
            .join('\n');
          if (summaryText.trim()) {
            await brain.remember({
              scopeType: 'project',
              scopeId: proj,
              kind: 'episode',
              title: t.title,
              content: summaryText,
              tags: ['studio-thread'],
              sourceRefs: [{ sourceType: 'studio', path: studioThreadsFile, recordId: t.id, at: mtime }],
            });
          }
        }
      }
    });
  }

  // 3. Crypto reports, daily exports & intelligence -> domain:research.crypto
  const cryptoDir = join(options.hubDataDir, 'crypto');
  const cryptoFiles = [
    ...listFiles(join(cryptoDir, 'daily'), ['.md']),
    ...listFiles(join(cryptoDir, 'intelligence'), ['.md']),
  ];
  for (const file of cryptoFiles) {
    await processFile(file, 'crypto', async (raw, mtime) => {
      const firstHeading = raw.split(/\r?\n/u).find(l => l.startsWith('#'))?.replace(/^#+\s*/u, '').trim();
      await brain.remember({
        scopeType: 'domain',
        scopeId: 'research.crypto',
        kind: 'knowledge',
        title: firstHeading || basename(file, '.md'),
        content: markdownBody(raw),
        replaceSource: true,
        tags: ['crypto', 'research'],
        sourceRefs: [{ sourceType: 'crypto', path: file, at: mtime }],
      });
    });
  }

  // 4. Assistant tasks -> domain:ops
  const assistantTasks = listFiles(join(options.hubDataDir, 'assistant', 'tasks'), ['.md']);
  for (const file of assistantTasks) {
    await processFile(file, 'assistant', async (raw, mtime) => {
      const content = markdownBody(raw);
      await brain.remember({
        scopeType: 'domain',
        scopeId: 'ops',
        kind: 'fact',
        title: heading(content, basename(file, '.md')),
        content,
        replaceSource: true,
        tags: ['assistant', 'task'],
        sourceRefs: [{ sourceType: 'assistant', path: file, at: mtime }],
      });
    });
  }

  // 5. Collected items -> domain:ops
  const itemFiles = listFiles(join(options.hubDataDir, 'items'), ['.md', '.json']);
  for (const file of itemFiles) {
    await processFile(file, 'item', async (raw, mtime) => {
      const record = raw.match(/<!-- jws-record-v1:([A-Za-z0-9+/=]+) -->\s*$/u);
      const item = (record ? JSON.parse(Buffer.from(record[1]!, 'base64').toString('utf8')) : file.endsWith('.json') ? JSON.parse(raw) : null) as Partial<Item> | null;
      const text = item && typeof item.text === 'string' ? item.text : markdownBody(raw);
      const title = item?.title || heading(text, basename(file));
      if (item?.signals?.sensitive || /^sensitive:\s*true\s*$/mu.test(raw) || analyzeMessage(text, title, mtime).sensitive) return false;
      if (item?.kind === 'image' || !text.trim()) return;
      await brain.remember({
        scopeType: 'domain',
        scopeId: 'ops',
        kind: 'fact',
        title: title.slice(0, 240),
        content: text,
        replaceSource: true,
        tags: ['collected-item'],
        sourceRefs: [{ sourceType: 'item', path: file, ...(item?.id ? { recordId: item.id } : {}), at: mtime }],
      });
    });
  }

  // 6. Kernel-home todo board -> domain:ops
  const kernelHome = options.kernelHomeDir ?? join(options.jwsRoot, 'data', 'kernel-home');
  const todoBoardFile = join(kernelHome, 'todo-board', 'board.json');
  if (existsSync(todoBoardFile)) {
    await processFile(todoBoardFile, 'kernel', async (raw, mtime) => {
      const board = JSON.parse(raw) as { items?: Array<{ title?: string; description?: string; status?: string; project?: string }> };
      for (const item of (board.items ?? [])) {
        if (!item.title) continue;
        const proj = item.project?.trim();
        await brain.remember({
          scopeType: proj ? 'project' : 'domain',
          scopeId: proj || 'ops',
          kind: 'fact',
          title: item.title,
          content: `${item.description ?? item.title} (状态: ${item.status ?? 'unknown'})`,
          tags: ['todo-board'],
          sourceRefs: [{ sourceType: 'kernel', path: todoBoardFile, at: mtime }],
        });
      }
    });
  }

  // 7. Jws notes/ & docs/ -> project:Jws
  const docFiles = [
    ...listFiles(join(options.jwsRoot, 'notes'), ['.md']),
    ...listFiles(join(options.jwsRoot, 'docs'), ['.md']),
  ];
  for (const file of docFiles) {
    await processFile(file, 'note', async (raw, mtime) => {
      const heading = raw.split(/\r?\n/u).find(l => l.startsWith('#'))?.replace(/^#+\s*/u, '').trim();
      await brain.remember({
        scopeType: 'project',
        scopeId: 'Jws',
        kind: 'knowledge',
        title: heading || basename(file, '.md'),
        content: markdownBody(raw),
        replaceSource: true,
        tags: ['docs'],
        sourceRefs: [{ sourceType: 'note', path: file, at: mtime }],
      });
    });
  }

  return summary;
}
