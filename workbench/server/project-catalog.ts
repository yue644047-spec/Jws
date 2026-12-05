import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { isAllowedProjectPath } from './config.ts';
import { ENGINEERING_PROJECT_KINDS, RESEARCH_PROJECT_KINDS } from '../shared/project-manager.ts';
import type { ProjectCatalogEntry, ProjectCatalogSnapshot } from '../shared/project-manager.ts';

export class ProjectCatalogError extends Error {
  readonly status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

const MANAGED_KINDS = new Set<string>([...ENGINEERING_PROJECT_KINDS, ...RESEARCH_PROJECT_KINDS]);
const KNOWN_KINDS = new Set([...MANAGED_KINDS, '上游副本', '历史归档', '配置空壳', '运行环境', '素材产物', '实验残留']);
function object(value: unknown): value is Record<string, unknown> { return Boolean(value) && typeof value === 'object' && !Array.isArray(value); }
function text(value: unknown, label: string, max = 3000): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw new ProjectCatalogError(500, `项目盘点的${label}无效`);
  return value.trim();
}
function normalized(path: string): string { const result = resolve(path); return process.platform === 'win32' ? result.toLowerCase() : result; }

export function catalogEntryForDirectory(catalog: ProjectCatalogSnapshot | null, cwd: string): ProjectCatalogEntry | null {
  if (!catalog) return null;
  const keys = new Set([normalized(cwd)]);
  try { keys.add(normalized(realpathSync(cwd))); } catch { /* A removed project remains visible through its saved directory. */ }
  return catalog.entries.find(entry => [entry.path, entry.canonicalPath, entry.codeRoot, join(entry.canonicalPath, relative(entry.path, entry.codeRoot))].some(path => keys.has(normalized(path)))) ?? null;
}

export function readProjectCatalog(jwsRoot: string, projectsRoot: string): ProjectCatalogSnapshot | null {
  const docs = join(jwsRoot, 'docs');
  if (!existsSync(docs)) return null;
  const names = readdirSync(docs).filter(name => /^app-project-catalog-\d{8}\.json$/u.test(name)).sort().reverse();
  if (!names[0]) return null;
  const file = join(docs, names[0]);
  let value: unknown;
  try {
    if (statSync(file).size > 2_000_000) throw new Error('large-file');
    value = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/u, ''));
  } catch { throw new ProjectCatalogError(500, '项目盘点无法读取，请检查最新的项目目录 JSON；现有项目未被更改'); }
  if (!object(value) || value.schemaVersion !== 1 || typeof value.asOfDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(value.asOfDate) || !Array.isArray(value.projects) || value.projects.length > 512) throw new ProjectCatalogError(500, '项目盘点格式无效，现有项目未被更改');
  const seenNames = new Set<string>();
  const seenPaths = new Set<string>();
  const entries = value.projects.map((raw): ProjectCatalogEntry => {
    if (!object(raw)) throw new ProjectCatalogError(500, '项目盘点条目无效');
    const name = text(raw.name, '名称', 120);
    const path = resolve(text(raw.path, '目录', 4096));
    if (!isAllowedProjectPath(path, projectsRoot, jwsRoot)) throw new ProjectCatalogError(500, `项目盘点目录超出当前项目根目录：${name}`);
    let available = false;
    let canonicalPath = path;
    try { available = statSync(path).isDirectory(); if (available) canonicalPath = realpathSync(path); } catch { /* Missing directories are marked unavailable instead of being created. */ }
    const key = normalized(canonicalPath);
    if (seenNames.has(name) || seenPaths.has(key)) throw new ProjectCatalogError(500, '项目盘点存在重复名称或目录');
    seenNames.add(name); seenPaths.add(key);
    const kind = text(raw.kind, '类型', 40);
    if (!KNOWN_KINDS.has(kind)) throw new ProjectCatalogError(500, `不支持的项目盘点类型：${kind}`);
    if (!Array.isArray(raw.stack) || raw.stack.length > 30 || raw.stack.some(item => typeof item !== 'string' || item.length > 120) || !Array.isArray(raw.sources) || raw.sources.length > 30 || raw.sources.some(source => typeof source !== 'string')) throw new ProjectCatalogError(500, `项目盘点的技术栈或来源无效：${name}`);
    const codeRoot = typeof raw.codeRoot === 'string' && raw.codeRoot.trim() ? resolve(raw.codeRoot) : path;
    const sources = (raw.sources as string[]).map(source => resolve(source));
    if (!isAllowedProjectPath(codeRoot, path) || sources.some(source => !isAllowedProjectPath(source, path))) throw new ProjectCatalogError(500, `项目盘点的代码或来源目录越界：${name}`);
    return { name, path, canonicalPath, codeRoot, category: text(raw.category, '分类', 120), kind, summary: text(raw.summary, '摘要'), stage: text(raw.stage, '阶段'), nextStep: text(raw.nextStep, '下一步'), stack: raw.stack as string[], sources, enrollable: MANAGED_KINDS.has(kind), available };
  });
  return { asOfDate: value.asOfDate, entries };
}
