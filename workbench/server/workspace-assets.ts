import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { dirname, extname, join, posix, relative, resolve, sep } from 'node:path';
import type { WorkspaceCatalog, WorkspaceCatalogItem, WorkspaceFileContent, WorkspaceFileEntry } from './types.ts';

const SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  '.next',
  '.turbo',
  '.vite',
  '__pycache__',
  '_legacy_archive',
  '.dsh',
  'artifacts',
  'data',
]);

const PREVIEW_MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
};

const DOC_EXTS = new Set(['.md', '.markdown', '.txt']);
const MAX_READ_BYTES = 300_000;
const MAX_ENTRIES = 300;
const MAX_SCAN_DIRS = 500;

function comparePathPrefix(target: string, root: string): boolean {
  const a = process.platform === 'win32' ? target.toLowerCase() : target;
  const b = process.platform === 'win32' ? root.toLowerCase() : root;
  const normalizedPrefix = b.endsWith(sep) ? b : b + sep;
  return a === b || a.startsWith(normalizedPrefix);
}

function isSensitiveRelPath(relUnix: string): boolean {
  const clean = relUnix.replace(/^\/+/u, '');
  if (!clean) return false;
  const segments = clean.split('/');
  for (const seg of segments) {
    const lower = seg.toLowerCase();
    if (lower === '.git' || lower === 'node_modules') return true;
    if (lower === '.env' || lower.startsWith('.env.')) return true;
    if (lower.startsWith('.credentials') || lower === 'credentials.yaml' || lower === 'credentials.json') return true;
    if (lower.endsWith('.pem') || lower.endsWith('.key') || lower.endsWith('.p12')) return true;
    if (lower.endsWith('.sqlite') || lower.endsWith('.sqlite3') || lower.endsWith('.db')) return true;
  }
  const lowerFull = clean.toLowerCase();
  if (lowerFull === 'hub/data' || lowerFull.startsWith('hub/data/')) return true;
  if (lowerFull === 'hub/model-api.env' || lowerFull.endsWith('/model-api.env')) return true;
  if (lowerFull === 'data/kernel-home' || lowerFull.startsWith('data/kernel-home/')) return true;
  return false;
}

function toRelUnix(rawPath: string): string {
  const normalized = posix.normalize(rawPath.replaceAll('\\', '/').trim() || '.');
  if (normalized === '.' || normalized === './') return '';
  if (normalized.startsWith('../') || normalized === '..' || normalized.startsWith('/')) {
    throw new Error('路径越界，仅允许访问当前项目内部文件');
  }
  return normalized.replace(/^\.\//u, '');
}

/**
 * Resolve a workspace-relative path strictly within cwd, blocking traversal,
 * symlink escapes, and sensitive secret/database directories.
 */
export function confineWorkspacePath(cwd: string, relPath = ''): { absPath: string; relPath: string } {
  const root = resolve(cwd);
  if (!existsSync(root)) {
    throw new Error('工作区目录不存在');
  }
  const realRoot = realpathSync(root);
  const rel = toRelUnix(relPath);
  if (isSensitiveRelPath(rel)) {
    throw new Error('敏感配置、凭据与数据库文件受保护，禁止浏览');
  }
  const candidate = resolve(root, rel || '.');
  if (!comparePathPrefix(candidate, root)) {
    throw new Error('路径越界，仅允许访问当前项目内部文件');
  }
  // New files must also stay inside the real workspace when a parent is a link.
  let ancestor = candidate;
  while (!existsSync(ancestor) && ancestor !== dirname(ancestor)) ancestor = dirname(ancestor);
  const realTarget = realpathSync(ancestor);
  if (!comparePathPrefix(realTarget, realRoot)) {
    throw new Error('禁止通过符号链接访问工作区外部文件');
  }
  if (isSensitiveRelPath(relative(realRoot, realTarget).replaceAll('\\', '/'))) {
    throw new Error('敏感配置、凭据与数据库文件受保护，禁止浏览');
  }
  return { absPath: candidate, relPath: rel };
}

export function listWorkspaceEntries(cwd: string, relPath = ''): { cwd: string; path: string; entries: WorkspaceFileEntry[] } {
  const { absPath, relPath: cleanRel } = confineWorkspacePath(cwd, relPath);
  if (!existsSync(absPath) || !statSync(absPath).isDirectory()) {
    throw new Error('目标目录不存在');
  }
  const raw = readdirSync(absPath, { withFileTypes: true });
  const entries: WorkspaceFileEntry[] = [];
  for (const dirent of raw) {
    if (dirent.isSymbolicLink()) continue;
    const childRel = cleanRel ? `${cleanRel}/${dirent.name}` : dirent.name;
    if (isSensitiveRelPath(childRel)) continue;
    if (dirent.isDirectory() && (dirent.name === '.git' || dirent.name === 'node_modules')) continue;
    const full = join(absPath, dirent.name);
    let st;
    try {
      st = statSync(full);
    } catch {
      continue;
    }
    const isDir = dirent.isDirectory();
    entries.push({
      name: dirent.name,
      path: childRel,
      kind: isDir ? 'dir' : 'file',
      size: isDir ? 0 : st.size,
      ext: isDir ? '' : extname(dirent.name).toLowerCase(),
      mtimeMs: Math.round(st.mtimeMs),
    });
  }
  entries.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'dir' ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  return {
    cwd: resolve(cwd),
    path: cleanRel,
    entries: entries.slice(0, MAX_ENTRIES),
  };
}

export function readWorkspaceFile(cwd: string, relPath: string): WorkspaceFileContent {
  if (!relPath.trim()) throw new Error('请指定文件路径');
  const { absPath, relPath: cleanRel } = confineWorkspacePath(cwd, relPath);
  if (!existsSync(absPath)) throw new Error('文件不存在');
  const st = statSync(absPath);
  if (!st.isFile()) throw new Error('目标不是普通文件');

  const name = cleanRel.split('/').pop() ?? cleanRel;
  const ext = extname(name).toLowerCase();
  const isPreviewable = ext in PREVIEW_MIME;

  const isBinaryExt = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.mp4', '.webm', '.pdf', '.docx', '.xlsx', '.woff', '.woff2', '.ttf', '.zip', '.exe']).has(ext);
  if (isBinaryExt) {
    return {
      path: cleanRel,
      name,
      ext,
      size: st.size,
      isBinary: true,
      isPreviewable,
      truncated: false,
      content: '',
    };
  }

  const rawBuf = readFileSync(absPath);
  const sliced = rawBuf.byteLength > MAX_READ_BYTES ? rawBuf.subarray(0, MAX_READ_BYTES) : rawBuf;
  const looksBinary = sliced.includes(0);
  if (looksBinary) {
    return {
      path: cleanRel,
      name,
      ext,
      size: st.size,
      isBinary: true,
      isPreviewable,
      truncated: false,
      content: '',
    };
  }

  return {
    path: cleanRel,
    name,
    ext,
    size: st.size,
    isBinary: false,
    isPreviewable,
    truncated: rawBuf.byteLength > MAX_READ_BYTES,
    content: sliced.toString('utf8'),
  };
}

function demoKindForExt(ext: string): WorkspaceCatalogItem['kind'] | null {
  if (ext === '.html' || ext === '.htm') return 'html';
  if (ext === '.svg') return 'svg';
  if (ext === '.png' || ext === '.jpg' || ext === '.jpeg' || ext === '.webp' || ext === '.gif') return 'image';
  if (ext === '.mp4' || ext === '.webm') return 'video';
  return null;
}

function docPriority(relPath: string): number {
  const lower = relPath.toLowerCase();
  if (lower === 'readme.md' || lower === 'readme.zh.md') return 0;
  if (lower.startsWith('docs/')) return 1;
  if (!lower.includes('/')) return 2;
  return 3;
}

function demoPriority(item: WorkspaceCatalogItem): number {
  const lower = item.path.toLowerCase();
  if (item.kind === 'html' && (lower.includes('diagram') || lower.includes('demo') || lower.includes('showcase'))) return 0;
  if (item.kind === 'html' && (lower.endsWith('/index.html') || lower === 'index.html')) return 1;
  if (item.kind === 'html') return 2;
  if (item.kind === 'video') return 3;
  if (item.kind === 'image' || item.kind === 'svg') return 4;
  return 5;
}

function isInternalStudioUiShell(relUnix: string): boolean {
  const lower = relUnix.toLowerCase();
  return (
    lower === 'workbench/dist/index.html' ||
    lower === 'workbench/frontend/dist/index.html' ||
    lower === 'workbench/frontend/index.html'
  );
}

export function scanWorkspaceCatalog(cwd: string): WorkspaceCatalog {
  const root = resolve(cwd);
  if (!existsSync(root)) return { cwd: root, docs: [], demos: [] };

  const docs: WorkspaceCatalogItem[] = [];
  const demos: WorkspaceCatalogItem[] = [];
  let visitedDirs = 0;

  const walk = (dirAbs: string, relPrefix: string, depth: number) => {
    if (depth > 4 || visitedDirs >= MAX_SCAN_DIRS) return;
    visitedDirs++;
    let dirents;
    try {
      dirents = readdirSync(dirAbs, { withFileTypes: true });
    } catch {
      return;
    }
    for (const d of dirents) {
      if (d.isSymbolicLink()) continue;
      const rel = relPrefix ? `${relPrefix}/${d.name}` : d.name;
      if (isSensitiveRelPath(rel)) continue;
      if (d.isDirectory()) {
        if (SKIP_DIRS.has(d.name)) continue;
        walk(join(dirAbs, d.name), rel, depth + 1);
        continue;
      }
      if (!d.isFile()) continue;
      const ext = extname(d.name).toLowerCase();
      const docMatch = DOC_EXTS.has(ext);
      const demoKind = demoKindForExt(ext);
      if (!docMatch && !demoKind) continue;

      let st;
      try {
        st = statSync(join(dirAbs, d.name));
      } catch {
        continue;
      }
      if (docMatch && docs.length < 150) {
        docs.push({ path: rel, name: d.name, ext, kind: 'doc', size: st.size, mtimeMs: Math.round(st.mtimeMs) });
      }
      if (demoKind && !isInternalStudioUiShell(rel) && demos.length < 120) {
        demos.push({ path: rel, name: d.name, ext, kind: demoKind, size: st.size, mtimeMs: Math.round(st.mtimeMs) });
      }
    }
  };

  walk(root, '', 0);

  docs.sort((a, b) => docPriority(a.path) - docPriority(b.path) || b.mtimeMs - a.mtimeMs);
  demos.sort((a, b) => demoPriority(a) - demoPriority(b) || b.mtimeMs - a.mtimeMs);

  return {
    cwd: root,
    docs: docs.slice(0, 60),
    demos: demos.slice(0, 50),
  };
}

export function resolvePreviewFile(cwd: string, relPath: string): { absPath: string; mimeType: string } {
  const { absPath, relPath: cleanRel } = confineWorkspacePath(cwd, relPath);
  if (!cleanRel || !existsSync(absPath) || !statSync(absPath).isFile()) {
    throw new Error('预览文件不存在');
  }
  const ext = extname(cleanRel).toLowerCase();
  const mimeType = PREVIEW_MIME[ext];
  if (!mimeType) {
    throw new Error('不支持预览该文件类型');
  }
  return { absPath, mimeType };
}
