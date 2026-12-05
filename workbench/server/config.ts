import { existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import type { ProjectInfo } from './types.ts';

export interface StudioConfig {
  jwsRoot: string;
  projectsRoot: string;
  archiveHome: string;
  hubConfigPath: string;
  hubDataDir: string;
  studioDataDir: string;
  defaultProvider: string;
  defaultModel: string;
  defaultBaseUrl: string;
  commandTimeoutMs: number;
}

function readHubModelDefaults(jwsRoot: string): { model?: string; baseUrl?: string } {
  const file = join(jwsRoot, 'hub', 'model-api.json');
  if (!existsSync(file)) return {};
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as { model?: unknown; baseUrl?: unknown };
    return {
      ...(typeof raw.model === 'string' && raw.model.trim() ? { model: raw.model.trim() } : {}),
      ...(typeof raw.baseUrl === 'string' && raw.baseUrl.trim() ? { baseUrl: raw.baseUrl.trim() } : {}),
    };
  } catch {
    return {};
  }
}

export function resolveStudioConfig(overrides: Partial<StudioConfig> = {}): StudioConfig {
  const jwsRoot = resolve(overrides.jwsRoot ?? process.env.JWS_ROOT ?? resolve(import.meta.dirname, '..', '..'));
  const projectsRoot = resolve(overrides.projectsRoot ?? process.env.JWS_PROJECTS_ROOT ?? resolve(jwsRoot, '..'));
  const archiveHome = resolve(overrides.archiveHome ?? process.env.JWS_ARCHIVE_HOME ?? join(jwsRoot, 'data', 'kernel-home'));
  const hubConfigPath = resolve(overrides.hubConfigPath ?? join(jwsRoot, 'hub', 'config.json'));
  const hubDataDir = resolve(overrides.hubDataDir ?? join(jwsRoot, 'hub', 'data'));
  const studioDataDir = resolve(overrides.studioDataDir ?? join(hubDataDir, 'studio'));
  const hubDefaults = readHubModelDefaults(jwsRoot);

  return {
    jwsRoot,
    projectsRoot,
    archiveHome,
    hubConfigPath,
    hubDataDir,
    studioDataDir,
    defaultProvider: overrides.defaultProvider ?? 'deepseek',
    defaultModel: overrides.defaultModel ?? hubDefaults.model ?? 'deepseek-flash',
    defaultBaseUrl: overrides.defaultBaseUrl ?? process.env.DEEPSEEK_BASE_URL ?? hubDefaults.baseUrl ?? 'https://api.deepseek.com/v1',
    commandTimeoutMs: overrides.commandTimeoutMs ?? 900_000,
  };
}

function isInsideDir(targetPath: string, rootDir: string): boolean {
  const normalizedTarget = resolve(targetPath);
  const normalizedRoot = resolve(rootDir);
  const normA = process.platform === 'win32' ? normalizedTarget.toLowerCase() : normalizedTarget;
  const normB = process.platform === 'win32' ? normalizedRoot.toLowerCase() : normalizedRoot;
  const prefix = normB.endsWith('\\') || normB.endsWith('/') ? normB : normB + (process.platform === 'win32' ? '\\' : '/');
  return normA === normB || normA.startsWith(prefix);
}

export function isAllowedProjectPath(targetPath: string, projectsRoot: string, jwsRoot?: string): boolean {
  return isInsideDir(targetPath, projectsRoot) || (jwsRoot !== undefined && isInsideDir(targetPath, jwsRoot));
}

export function createWorkspaceDirectory(projectsRoot: string, rawFolderName: string): string {
  const name = rawFolderName.trim();
  if (!name || name.length > 80 || /[\\/:*?"<>|\x00-\x1f]/u.test(name) || name === '.' || name === '..') {
    throw new Error('新项目目录名称不合法（请使用单层文件夹名，不要包含路径分隔符或特殊字符）');
  }
  const root = resolve(projectsRoot);
  const target = resolve(root, name);
  if (!isInsideDir(target, root) || target === root) {
    throw new Error('目标目录必须位于工作区根目录下');
  }
  if (!existsSync(target)) {
    mkdirSync(target, { recursive: true });
  }
  return target;
}

function readGitMetadataFast(projectDir: string): { isGitRepo: boolean; branch: string | null; upstream: string | null } {
  const gitDir = join(projectDir, '.git');
  if (!existsSync(gitDir)) return { isGitRepo: false, branch: null, upstream: null };

  let branch: string | null = null;
  let upstream: string | null = null;
  try {
    const headPath = join(gitDir, 'HEAD');
    if (existsSync(headPath)) {
      const head = readFileSync(headPath, 'utf8').trim();
      if (head.startsWith('ref: refs/heads/')) branch = head.slice('ref: refs/heads/'.length);
      else if (head) branch = head.slice(0, 7);
    }
    if (branch) {
      const cfgPath = join(gitDir, 'config');
      if (existsSync(cfgPath)) {
        const cfg = readFileSync(cfgPath, 'utf8');
        const escaped = branch.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
        const sec = new RegExp(`\\[branch "${escaped}"\\][^\\[]*remote\\s*=\\s*(\\S+)`, 'u').exec(cfg);
        if (sec?.[1]) upstream = `${sec[1]}/${branch}`;
      }
    }
  } catch { /* unreadable git metadata */ }

  return { isGitRepo: true, branch, upstream };
}

export async function listProjects(projectsRoot: string, jwsRoot: string): Promise<ProjectInfo[]> {
  if (!existsSync(projectsRoot)) return [];
  const entries = readdirSync(projectsRoot, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== 'node_modules')
    .sort((a, b) => {
      const pa = resolve(projectsRoot, a.name);
      const pb = resolve(projectsRoot, b.name);
      if (pa === resolve(jwsRoot)) return -1;
      if (pb === resolve(jwsRoot)) return 1;
      return a.name.localeCompare(b.name);
    });

  return entries.map(entry => {
    const full = resolve(projectsRoot, entry.name);
    const meta = readGitMetadataFast(full);
    return {
      name: basename(full),
      path: full,
      ...meta,
    };
  });
}
