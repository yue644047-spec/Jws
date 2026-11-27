import { existsSync, readdirSync, statSync, mkdirSync, mkdtempSync, copyFileSync, rmSync } from 'node:fs';
import { join, basename, resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';

function fingerprint(path) {
  try { const stat = statSync(path, { bigint: true }); return stat.size + ':' + stat.mtimeNs; }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

/** Snapshot a stable DB+WAL pair so SQLite never creates sidecars in the previous workbench. */
function snapshot(source, root) {
  mkdirSync(root, { recursive: true });
  const directory = mkdtempSync(join(root, 'dsh-view-'));
  const target = join(directory, 'brain.sqlite');
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      const before = [fingerprint(source), fingerprint(source + '-wal')];
      copyFileSync(source, target);
      if (before[1] !== null) copyFileSync(source + '-wal', target + '-wal');
      else rmSync(target + '-wal', { force: true });
      const after = [fingerprint(source), fingerprint(source + '-wal')];
      if (before.every((value, index) => value === after[index])) return { directory, target };
    }
    throw new Error('旧 DSH 资料库正在写入，请稍后刷新');
  } catch (error) {
    if (resolve(directory).startsWith(resolve(root) + sep)) rmSync(directory, { recursive: true, force: true });
    throw error;
  }
}

/** The previous workbench remains the authority; this adapter only opens its DB read-only. */
export async function legacyLibrary(dshHome, cacheRoot = join(tmpdir(), 'jws-workbench-read-cache')) {
  const path = join(dshHome, 'storages', 'brain.sqlite');
  if (!existsSync(path)) return { available: false, projects: [], notes: [], error: null };
  const { DatabaseSync } = await import('node:sqlite');
  let database, copy;
  try {
    copy = snapshot(path, cacheRoot);
    database = new DatabaseSync(copy.target, { readOnly: true, timeout: 1000 });
    const read = table => {
      const present = database.prepare('SELECT name FROM sqlite_master WHERE type = ? AND name = ?').get('table', table);
      if (!present) return [];
      return database.prepare(`SELECT key, value FROM "${table}" LIMIT 3000`).all().flatMap(row => {
        try {
          const value = JSON.parse(row.value);
          const record = value.record ?? value;
          return record && typeof record === 'object' ? [{ ...record, id: String(record.id ?? row.key) }] : [];
        } catch { return []; }
      });
    };
    const projects = read('u_brain_projects').filter(row => typeof row.name === 'string' && !row.archived).map(row => ({ id: 'legacy:' + row.id, name: row.name, path: typeof row.workspacePath === 'string' ? row.workspacePath : null, source: 'DSH 历史', description: typeof row.description === 'string' ? row.description.slice(0, 300) : '' }));
    const notes = read('u_brain_notes').filter(row => typeof row.title === 'string').map(row => ({ id: 'legacy:' + row.id, title: row.title, content: typeof row.content === 'string' ? row.content.slice(0, 100_000) : '', folder: row.folder ?? '', updatedAt: row.updatedAt ?? row.createdAt ?? 0, source: 'DSH 历史', readonly: true }));
    return { available: true, projects, notes, error: null };
  } catch {
    return { available: false, projects: [], notes: [], error: 'DSH 历史资料暂不可读；原数据库未被修改' };
  } finally {
    database?.close();
    if (copy && resolve(copy.directory).startsWith(resolve(cacheRoot) + sep)) rmSync(copy.directory, { recursive: true, force: true });
  }
}

export function localProjects(root, workspaceRoot) {
  const rows = [{ id: 'local:jws', name: '个人工作台 · Jws', path: workspaceRoot, source: '本机', description: '信息收集、事项跟进、币圈与手机提醒' }];
  if (!existsSync(root)) return rows;
  for (const entry of readdirSync(root, { withFileTypes: true }).slice(0, 300)) {
    if (!entry.isDirectory() || entry.name.startsWith('_') || entry.name.startsWith('.')) continue;
    const path = join(root, entry.name);
    if (resolve(path).toLowerCase() === resolve(workspaceRoot).toLowerCase()) continue;
    rows.push({ id: 'local:' + entry.name, name: entry.name, path, source: '本机项目', description: entry.name === 'deepseek-harness' ? '个人工作台的 DSH 运行内核' : '' });
  }
  return rows;
}

export function mergeProjects(local, legacy) {
  const found = new Map();
  for (const row of [...local, ...legacy]) {
    const key = row.path ? row.path.replace(/[\\/]+$/g, '').toLowerCase() : row.id;
    const previous = found.get(key);
    found.set(key, previous ? { ...previous, name: row.name, description: row.description || previous.description, source: row.source } : row);
  }
  return [...found.values()].map(row => ({ ...row, exists: Boolean(row.path && existsSync(row.path) && statSync(row.path).isDirectory()), shortPath: row.path ? basename(row.path) : '' }));
}
