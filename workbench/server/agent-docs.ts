import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { isAllowedProjectPath } from './config.ts';
import { confineWorkspacePath } from './workspace-assets.ts';
import type { AgentDocEntry, AgentDocFile, AgentDocScope, AgentDocsOverview } from '../shared/agent-docs.ts';

export class AgentDocsError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

const fail = (message: string, status = 400): never => { throw new AgentDocsError(status, message); };

/** 单个 agent.md 的体积上限：底层规则是给人读的短文档，超过 200KB 基本是误操作。 */
const MAX_DOC_BYTES = 200_000;
/** 规则仓库最多列出的文件数，避免误把大目录当仓库。 */
const MAX_ENTRIES = 200;
const DOC_NAME = 'agent.md';
const BACKUP_SUFFIX = '.bak';

export interface AgentDocsDependencies {
  /** 规则仓库根目录（默认 D:\app\Jws\agent.md）。 */
  libraryRoot: string;
  /** 允许管理规则的工作区根目录集合。 */
  allowedRoots: string[];
  now?: () => number;
}

function normalize(text: string): string {
  return text.replace(/^\uFEFF/u, '').replace(/\r\n/gu, '\n');
}

function isInside(target: string, root: string): boolean {
  const a = process.platform === 'win32' ? resolve(target).toLowerCase() : resolve(target);
  const b = process.platform === 'win32' ? resolve(root).toLowerCase() : resolve(root);
  const prefix = b.endsWith('\\') || b.endsWith('/') ? b : b + (process.platform === 'win32' ? '\\' : '/');
  return a === b || a.startsWith(prefix);
}

/** 工作区名只允许单层文件夹名，禁止路径分隔符与 Windows 保留字符。 */
function safeWorkspaceName(raw: string): string {
  const name = raw.trim();
  if (!name) fail('请指定工作区名称');
  if (name.length > 80) fail('工作区名称过长');
  if (/[\\/:*?"<>|\x00-\x1f]/u.test(name) || name === '.' || name === '..') {
    fail('工作区名称不合法（请使用单层文件夹名）');
  }
  return name;
}

/**
 * agent.md 规则仓库：每个工作区一份底层规则，集中存放在 libraryRoot 下。
 * 写入采用「临时文件 + 重命名」的原子替换，并在覆盖前保留一份 .bak 备份。
 */
export class AgentDocsService {
  private readonly libraryRoot: string;
  private readonly allowedRoots: string[];
  private readonly now: () => number;

  constructor(deps: AgentDocsDependencies) {
    this.libraryRoot = resolve(deps.libraryRoot);
    this.allowedRoots = deps.allowedRoots.map(root => resolve(root));
    this.now = deps.now ?? Date.now;
  }

  /** 规则仓库路径（前端展示用）。 */
  get root(): string {
    return this.libraryRoot;
  }

  private ensureLibrary(): void {
    if (!existsSync(this.libraryRoot)) mkdirSync(this.libraryRoot, { recursive: true });
  }

  private assertWorkspace(cwd: string): string {
    const target = resolve(cwd);
    if (!this.allowedRoots.some(root => isInside(target, root))) fail('该目录不在允许管理规则的工作区范围内', 403);
    if (!existsSync(target) || !statSync(target).isDirectory()) fail('工作区目录不存在', 404);
    return target;
  }

  private libraryFile(workspaceName: string): string {
    const name = safeWorkspaceName(workspaceName);
    const file = join(this.libraryRoot, `${name}.md`);
    if (!isInside(file, this.libraryRoot)) fail('规则文件路径越界', 403);
    return file;
  }

  private workspaceFile(cwd: string): string {
    const { absPath } = confineWorkspacePath(cwd, DOC_NAME);
    return absPath;
  }

  private readDoc(file: string, scope: AgentDocScope, workspaceName: string, workspacePath: string): AgentDocFile {
    if (!existsSync(file)) {
      return { scope, workspaceName, workspacePath, path: file, exists: false, content: '', bytes: 0, updatedAt: null, backupAt: null };
    }
    const st = statSync(file);
    if (!st.isFile()) fail('规则文件不是普通文件', 409);
    if (st.size > MAX_DOC_BYTES) fail('规则文件超过 200KB，请先精简后再编辑', 413);
    const backup = file + BACKUP_SUFFIX;
    return {
      scope,
      workspaceName,
      workspacePath,
      path: file,
      exists: true,
      content: normalize(readFileSync(file, 'utf8')),
      bytes: st.size,
      updatedAt: Math.round(st.mtimeMs),
      backupAt: existsSync(backup) ? Math.round(statSync(backup).mtimeMs) : null,
    };
  }

  /** 列出规则仓库中已有的规则文件。 */
  listLibrary(): AgentDocEntry[] {
    if (!existsSync(this.libraryRoot)) return [];
    const entries: AgentDocEntry[] = [];
    for (const dirent of readdirSync(this.libraryRoot, { withFileTypes: true })) {
      if (!dirent.isFile() || !dirent.name.toLowerCase().endsWith('.md')) continue;
      if (dirent.name.toLowerCase().endsWith(BACKUP_SUFFIX)) continue;
      const full = join(this.libraryRoot, dirent.name);
      let st;
      try { st = statSync(full); } catch { continue; }
      entries.push({
        workspaceName: dirent.name.slice(0, -3),
        path: full,
        bytes: st.size,
        updatedAt: Math.round(st.mtimeMs),
      });
    }
    entries.sort((a, b) => a.workspaceName.localeCompare(b.workspaceName));
    return entries.slice(0, MAX_ENTRIES);
  }

  /** 读取某个工作区的规则：仓库副本 + 工作区内的 agent.md。 */
  read(cwd: string): AgentDocsOverview {
    const workspacePath = this.assertWorkspace(cwd);
    const workspaceName = basename(workspacePath);
    return {
      libraryRoot: this.libraryRoot,
      workspaceName,
      workspacePath,
      library: this.readDoc(this.libraryFile(workspaceName), 'library', workspaceName, workspacePath),
      workspace: this.readDoc(this.workspaceFile(workspacePath), 'workspace', workspaceName, workspacePath),
      entries: this.listLibrary(),
    };
  }

  /** 保存规则；scope=library 写规则仓库，scope=workspace 写工作区根目录的 agent.md。 */
  save(cwd: string, scope: AgentDocScope, content: string): AgentDocsOverview {
    if (typeof content !== 'string') fail('规则内容必须是文本');
    const bytes = Buffer.byteLength(content, 'utf8');
    if (bytes > MAX_DOC_BYTES) fail('规则内容超过 200KB，请先精简', 413);
    const workspacePath = this.assertWorkspace(cwd);
    const workspaceName = basename(workspacePath);
    const file = scope === 'library' ? this.libraryFile(workspaceName) : this.workspaceFile(workspacePath);

    mkdirSync(resolve(file, '..'), { recursive: true });
    if (existsSync(file)) {
      const st = statSync(file);
      if (!st.isFile()) fail('目标路径不是普通文件', 409);
      writeFileSync(file + BACKUP_SUFFIX, readFileSync(file));
    }
    const tmp = `${file}.${String(this.now())}.tmp`;
    writeFileSync(tmp, content, 'utf8');
    renameSync(tmp, file);
    return this.read(workspacePath);
  }

  /** 删除规则仓库中的副本（工作区内的 agent.md 不通过接口删除，避免误删项目文件）。 */
  remove(cwd: string): AgentDocsOverview {
    const workspacePath = this.assertWorkspace(cwd);
    const file = this.libraryFile(basename(workspacePath));
    if (existsSync(file)) rmSync(file, { force: true });
    return this.read(workspacePath);
  }
}

/** 供测试与调用方复用的路径校验。 */
export function isAllowedAgentDocPath(target: string, projectsRoot: string, jwsRoot: string): boolean {
  return isAllowedProjectPath(target, projectsRoot, jwsRoot);
}
