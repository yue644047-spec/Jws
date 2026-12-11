import { randomUUID } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { basename, extname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import type {
  AgentCategory,
  AgentContextContractItem,
  AgentHireCheckResult,
  AgentManifest,
  AgentPermissionCap,
  CopiedResourceMeta,
  DirectorProject,
  FlowKind,
  LoadedSkillExcerpt,
  LocalRepoHealth,
  ResourceAsset,
  ResourceKind,
  ResourceRevision,
  SkillCatalogItem,
} from '../shared/director.ts';
import { isAllowedProjectPath } from './config.ts';
import { DirectorDatabase, DirectorError } from './director-db.ts';
import { execGit } from './git.ts';
import { hashContent, hashFile, resolveSafePath } from './tool-gateway.ts';

const SCRIPT_EXTENSIONS = new Set([
  '.js',
  '.mjs',
  '.cjs',
  '.ts',
  '.py',
  '.ps1',
  '.sh',
  '.bat',
  '.cmd',
  '.exe',
]);

const DANGEROUS_SKILL_PATTERNS: Array<{ label: string; pattern: RegExp }> = [
  { label: 'rm_rf', pattern: /\brm\s+-rf\b/iu },
  { label: 'curl_pipe_shell', pattern: /\b(?:curl|wget)\b[^\n|]*\|\s*(?:sh|bash|zsh|pwsh|powershell)/iu },
  { label: 'invoke_expression', pattern: /\b(?:Invoke-Expression|iex)\b/iu },
  { label: 'eval_call', pattern: /\beval\s*\(/iu },
  { label: 'child_process_spawn', pattern: /\bchild_process\b|\bexecSync\b|\bspawnSync\b/iu },
  { label: 'fs_rm_sync', pattern: /\b(?:rmSync|rmdirSync|unlinkSync)\b/iu },
  { label: 'env_secret_exfil', pattern: /process\.env\.[A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD)/u },
  { label: 'fenced_script_exec', pattern: /```(?:bash|sh|powershell|pwsh|python|py|js|javascript)\b/iu },
];

export function computePermissionCap(
  category: AgentCategory,
  requested: Partial<AgentPermissionCap> = {},
): AgentPermissionCap {
  const tierRank: Record<AgentPermissionCap['maxRiskTier'], number> = { low: 0, medium: 1, high: 2 };
  const capTier = (
    maxAllowed: AgentPermissionCap['maxRiskTier'],
    wanted?: AgentPermissionCap['maxRiskTier'],
  ): AgentPermissionCap['maxRiskTier'] => {
    if (!wanted) return maxAllowed;
    return tierRank[wanted] <= tierRank[maxAllowed] ? wanted : maxAllowed;
  };

  if (category === 'qa' || category === 'research') {
    return {
      canWriteCode: false,
      canRunGit: false,
      canRunShell: false,
      canAccessNetwork: category === 'research' ? Boolean(requested.canAccessNetwork ?? true) : false,
      maxRiskTier: capTier('low', requested.maxRiskTier),
    };
  }
  if (category === 'design' || category === 'lead' || category === 'meta') {
    return {
      canWriteCode: false,
      canRunGit: false,
      canRunShell: false,
      canAccessNetwork: false,
      maxRiskTier: capTier('medium', requested.maxRiskTier),
    };
  }
  // engineering / ops allow scoped Worktree writes & tests, never unconditional high-risk bypass
  return {
    canWriteCode: requested.canWriteCode ?? true,
    canRunGit: requested.canRunGit ?? (category === 'engineering'),
    canRunShell: requested.canRunShell ?? true,
    canAccessNetwork: requested.canAccessNetwork ?? false,
    maxRiskTier: capTier('medium', requested.maxRiskTier),
  };
}

function parseSkillFrontmatter(raw: string, fallbackName: string): { name: string; description: string; license: string } {
  let name = fallbackName;
  let description = '';
  let license = 'workspace-internal';

  const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---/u.exec(raw);
  if (fmMatch?.[1]) {
    for (const line of fmMatch[1].split(/\r?\n/u)) {
      const colonIdx = line.indexOf(':');
      if (colonIdx <= 0) continue;
      const key = line.slice(0, colonIdx).trim().toLowerCase();
      const val = line.slice(colonIdx + 1).trim().replace(/^["']|["']$/gu, '');
      if (key === 'name' && val) name = val;
      if (key === 'description' && val) description = val;
      if (key === 'license' && val) license = val;
    }
  }
  if (!description) {
    const firstBodyLine = raw
      .replace(/^---[\s\S]*?---/u, '')
      .split(/\r?\n/u)
      .map(l => l.trim())
      .find(l => l.length > 0 && !l.startsWith('#'));
    description = firstBodyLine?.slice(0, 140) || `${name} 技能说明`;
  }
  return { name, description, license };
}

function detectDirectoryScripts(dirPath: string): boolean {
  try {
    for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === '.git') continue;
        if (detectDirectoryScripts(join(dirPath, entry.name))) return true;
      } else if (SCRIPT_EXTENSIONS.has(extname(entry.name).toLowerCase())) {
        return true;
      }
    }
  } catch {
    return false;
  }
  return false;
}

export function scanSkillContentFindings(raw: string): string[] {
  const findings: string[] = [];
  for (const rule of DANGEROUS_SKILL_PATTERNS) {
    if (rule.pattern.test(raw)) {
      findings.push(rule.label);
    }
  }
  return findings;
}

function collectSkillsFromRoot(
  rootDir: string,
  source: SkillCatalogItem['source'],
  out: SkillCatalogItem[],
): void {
  if (!existsSync(rootDir)) return;
  for (const entry of readdirSync(rootDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const skillDir = join(rootDir, entry.name);
    const skillMd = join(skillDir, 'SKILL.md');
    if (!existsSync(skillMd)) continue;
    const raw = readFileSync(skillMd, 'utf8');
    const meta = parseSkillFrontmatter(raw, entry.name);
    const findings = scanSkillContentFindings(raw);
    const hasScripts = detectDirectoryScripts(skillDir);
    out.push({
      id: entry.name,
      name: meta.name,
      description: meta.description,
      source,
      path: skillMd,
      hasScripts,
      sha256: hashContent(raw),
      license: meta.license,
      securityScanOk: findings.length === 0,
      scanFindings: findings,
    });
  }
}

export function scanLocalSkills(
  jwsRoot: string,
  hubDataDir: string,
  globalSkillsRoot = join(homedir(), '.agents', 'skills'),
): SkillCatalogItem[] {
  const rawItems: SkillCatalogItem[] = [];
  collectSkillsFromRoot(join(jwsRoot, '.agents', 'skills'), 'local', rawItems);
  collectSkillsFromRoot(join(hubDataDir, 'authored-skills'), 'authored', rawItems);
  if (globalSkillsRoot && existsSync(globalSkillsRoot)) {
    collectSkillsFromRoot(globalSkillsRoot, 'local', rawItems);
  }
  const seen = new Set<string>();
  const items: SkillCatalogItem[] = [];
  for (const item of rawItems) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    items.push(item);
  }
  items.sort((a, b) => a.id.localeCompare(b.id));
  return items;
}

export function scanExternalSkillPackage(pkg: {
  id: string;
  name: string;
  description?: string;
  sourceUrl: string;
  version: string;
  license: string;
  content: string;
  fileNames?: string[];
}): SkillCatalogItem {
  if (!pkg.sourceUrl.trim() || !pkg.version.trim() || !pkg.license.trim()) {
    throw new DirectorError(400, '外部 Skill 静态扫描必须提供来源地址、版本号与许可证');
  }
  const findings = scanSkillContentFindings(pkg.content);
  const hasScripts = Boolean(
    pkg.fileNames?.some(name => SCRIPT_EXTENSIONS.has(extname(name.trim()).toLowerCase())),
  );
  if (hasScripts) {
    findings.push('contains_executable_scripts');
  }
  return {
    id: pkg.id.trim(),
    name: pkg.name.trim() || pkg.id.trim(),
    description: pkg.description?.trim() || '外部候选 Skill',
    source: 'external',
    path: `${pkg.sourceUrl.trim()}@${pkg.version.trim()}`,
    hasScripts,
    sha256: hashContent(pkg.content),
    license: pkg.license.trim(),
    securityScanOk: findings.length === 0,
    scanFindings: findings,
  };
}

export function authorPureTextSkill(
  hubDataDir: string,
  input: { slug: string; name: string; description: string; instructions: string },
): SkillCatalogItem {
  const slug = input.slug.trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]{1,48}$/u.test(slug)) {
    throw new DirectorError(400, 'Skill slug 只能包含小写字母、数字和连字符（长度 2-49）');
  }
  const name = input.name.trim();
  const description = input.description.trim();
  const instructions = input.instructions.trim();
  if (!name || !description || !instructions) {
    throw new DirectorError(400, '自建纯文本 Skill 必须填写名称、描述与指导正文');
  }

  const combined = `---\nname: ${name}\ndescription: ${description}\nlicense: workspace-authored\n---\n\n# ${name}\n\n${instructions}\n`;
  const findings = scanSkillContentFindings(combined);
  if (findings.length > 0) {
    throw new DirectorError(
      400,
      `0 号员工自建 Skill 仅允许纯文本指导规范，检测到脚本/高危指令片段 (${findings.join(', ')})，已拦截`,
    );
  }

  const baseDir = resolve(hubDataDir, 'authored-skills');
  const skillDir = resolveSafePath(baseDir, slug);
  mkdirSync(skillDir, { recursive: true });
  const skillMdPath = resolveSafePath(skillDir, 'SKILL.md');
  writeFileSync(skillMdPath, combined, 'utf8');

  return {
    id: slug,
    name,
    description,
    source: 'authored',
    path: skillMdPath,
    hasScripts: false,
    sha256: hashContent(combined),
    license: 'workspace-authored',
    securityScanOk: true,
    scanFindings: [],
  };
}

function tokenizeKeywords(text: string): string[] {
  const parts = text
    .toLowerCase()
    .split(/[^a-z0-9\u4e00-\u9fff]+/u)
    .map(t => t.trim())
    .filter(t => t.length >= 2);
  const tokens: string[] = [];
  for (const part of parts) {
    tokens.push(part);
    const cjkSegments = part.match(/[\u4e00-\u9fff]{2,}/gu) ?? [];
    for (const seg of cjkSegments) {
      for (let i = 0; i <= seg.length - 2; i++) {
        tokens.push(seg.slice(i, i + 2));
      }
    }
  }
  return tokens;
}

export function checkBeforeHiring(
  db: DirectorDatabase,
  jwsRoot: string,
  hubDataDir: string,
  input: {
    name: string;
    category: AgentCategory;
    summary: string;
    desiredCapabilities?: string[];
  },
): AgentHireCheckResult {
  const manifests = db.listAgentManifests();
  const desiredCaps = (input.desiredCapabilities ?? []).map(s => s.trim().toLowerCase()).filter(Boolean);
  const queryTokens = new Set([
    ...tokenizeKeywords(input.name),
    ...tokenizeKeywords(input.summary),
    ...desiredCaps,
  ]);

  const duplicateCandidates: AgentHireCheckResult['duplicateCandidates'] = [];
  for (const agent of manifests) {
    const agentTokens = new Set([
      ...tokenizeKeywords(agent.name),
      ...tokenizeKeywords(agent.summary),
      ...agent.skills.map(s => s.toLowerCase()),
      ...agent.requiredCapabilities.map(c => c.toLowerCase()),
    ]);
    let overlap = 0;
    for (const token of queryTokens) {
      if (agentTokens.has(token)) overlap++;
    }
    const baseScore = queryTokens.size > 0 ? overlap / queryTokens.size : 0;
    const categoryBoost = agent.category === input.category ? 0.25 : 0;
    const similarity = Math.min(1, Number((baseScore + categoryBoost).toFixed(2)));
    if (similarity >= 0.35 || agent.name.trim().toLowerCase() === input.name.trim().toLowerCase()) {
      duplicateCandidates.push({
        agent,
        similarity,
        reason:
          agent.category === input.category
            ? `同属「${agent.category}」分类且能力关键词重合度 ${(similarity * 100).toFixed(0)}%`
            : `能力关键词重合度 ${(similarity * 100).toFixed(0)}%`,
      });
    }
  }
  duplicateCandidates.sort((a, b) => b.similarity - a.similarity);

  const localSkills = scanLocalSkills(jwsRoot, hubDataDir);
  const matchedLocalSkills: SkillCatalogItem[] = [];
  const matchedIds = new Set<string>();
  const missingCapabilities: string[] = [];

  for (const cap of desiredCaps) {
    const found = localSkills.find(skill => {
      const hay = `${skill.id} ${skill.name} ${skill.description}`.toLowerCase();
      return hay.includes(cap);
    });
    if (found) {
      if (!matchedIds.has(found.id)) {
        matchedIds.add(found.id);
        matchedLocalSkills.push(found);
      }
    } else {
      missingCapabilities.push(cap);
    }
  }

  return {
    duplicateCandidates,
    matchedLocalSkills,
    missingCapabilities,
    recommendedCap: computePermissionCap(input.category),
  };
}

export function hireOrUpdateAgent(
  db: DirectorDatabase,
  input: {
    id?: string;
    name: string;
    category: AgentCategory;
    summary: string;
    systemPrompt: string;
    skills?: string[];
    requiredCapabilities?: string[];
    contextContract?: AgentContextContractItem[];
    requestedCap?: Partial<AgentPermissionCap>;
    createdBy?: AgentManifest['createdBy'];
  },
): AgentManifest {
  const name = input.name.trim();
  const summary = input.summary.trim();
  const systemPrompt = input.systemPrompt.trim();
  if (!name || !summary || !systemPrompt) {
    throw new DirectorError(400, '岗位名称、简介与职责提示词不能为空');
  }

  const id = input.id?.trim() || `agent-${randomUUID().slice(0, 8)}`;
  const permissionCap = computePermissionCap(input.category, input.requestedCap);
  const manifest: AgentManifest = {
    id,
    version: '1.0.0',
    name,
    category: input.category,
    summary,
    systemPrompt,
    skills: (input.skills ?? []).map(s => s.trim()).filter(Boolean),
    requiredCapabilities: (input.requiredCapabilities ?? []).map(s => s.trim()).filter(Boolean),
    contextContract: input.contextContract ?? [],
    permissionCap,
    createdBy: input.createdBy ?? 'agent-builder',
    updatedAt: Date.now(),
  };
  return db.upsertAgentManifest(manifest);
}

export function trialChatAgent(
  manifest: AgentManifest,
  prompt: string,
  contextValues: Record<string, string> = {},
): {
  ok: boolean;
  missingRequiredContext: string[];
  reply: string;
  appliedCap: AgentPermissionCap;
} {
  const cleanPrompt = prompt.trim();
  if (!cleanPrompt) {
    throw new DirectorError(400, '试聊测试问题不能为空');
  }
  const missingRequiredContext = manifest.contextContract
    .filter(item => item.required && !(contextValues[item.key]?.trim()))
    .map(item => `${item.label} (${item.key})`);

  if (missingRequiredContext.length > 0) {
    return {
      ok: false,
      missingRequiredContext,
      reply: `试聊拦截：入职上下文契约缺少必填字段：${missingRequiredContext.join('、')}。`,
      appliedCap: manifest.permissionCap,
    };
  }

  const capSummary = [
    manifest.permissionCap.canWriteCode ? '允许 Worktree 写代码' : '禁止改代码',
    manifest.permissionCap.canRunGit ? '允许隔离分支 Git' : '禁止 Git 操作',
    manifest.permissionCap.canRunShell ? '允许受控命令行' : '禁止 Shell 执行',
  ].join(' / ');

  return {
    ok: true,
    missingRequiredContext: [],
    reply: [
      `[${manifest.name} v${manifest.version} · 岗前试聊演练]`,
      `已按边界接受任务：「${cleanPrompt.slice(0, 120)}」`,
      `挂载技能：${manifest.skills.length > 0 ? manifest.skills.join(', ') : '无额外 Skill（纯基础提示词）'}`,
      `代码级权限封顶：${capSummary}`,
      `执行准则摘要：${manifest.systemPrompt.slice(0, 160)}`,
    ].join('\n'),
    appliedCap: manifest.permissionCap,
  };
}

function bumpMinorVersion(version: string): string {
  const match = /^v?(\d+)\.(\d+)\.(\d+)$/u.exec(version.trim());
  if (!match) return '1.1.0';
  return `${match[1]}.${String(Number(match[2]) + 1)}.0`;
}

export function upgradeAgentFromFeedback(
  db: DirectorDatabase,
  agentId: string,
  feedback: string,
): AgentManifest {
  const cleanFeedback = feedback.trim();
  if (!cleanFeedback) {
    throw new DirectorError(400, '岗位升级经验说明不能为空');
  }
  const existing = db.getAgentManifest(agentId);
  const nextVersion = bumpMinorVersion(existing.version);
  const updated: AgentManifest = {
    ...existing,
    version: nextVersion,
    systemPrompt: `${existing.systemPrompt}\n\n[v${nextVersion} 验收教训沉淀] ${cleanFeedback}`,
    updatedAt: Date.now(),
  };
  return db.upsertAgentManifest(updated);
}

function nextRevisionLabel(revisions: ResourceRevision[]): string {
  return `v${String(revisions.length + 1)}`;
}

export function saveResourceRevision(
  db: DirectorDatabase,
  assetsRoot: string,
  input: {
    assetId?: string;
    kind?: ResourceKind;
    title?: string;
    author?: string;
    changeNote?: string;
    license?: string;
    content: string;
  },
): ResourceAsset {
  const content = input.content;
  if (!content.trim()) {
    throw new DirectorError(400, '资源文档内容不能为空');
  }

  let existing: ResourceAsset | null = null;
  if (input.assetId?.trim()) {
    try {
      existing = db.getResourceAsset(input.assetId.trim());
    } catch {
      existing = null;
    }
  }

  const id = existing?.id ?? (input.assetId?.trim() || `res-${randomUUID().slice(0, 8)}`);
  const title = input.title?.trim() || existing?.title;
  if (!title) {
    throw new DirectorError(400, '新建资源资产必须指定标题');
  }
  const kind = input.kind ?? existing?.kind ?? 'doc';
  const license = input.license?.trim() || existing?.license || 'CC-BY-4.0 / 内部可复用';
  const author = input.author?.trim() || 'user';
  const changeNote = input.changeNote?.trim() || (existing ? '迭代更新' : '初始版本');

  const revisions = existing ? [...existing.revisions] : [];
  const version = nextRevisionLabel(revisions);
  const assetDir = resolveSafePath(assetsRoot, id);
  mkdirSync(assetDir, { recursive: true });
  const filePath = resolveSafePath(assetDir, `${version}.txt`);
  writeFileSync(filePath, content, 'utf8');
  const sha256 = hashFile(filePath);
  const now = Date.now();

  revisions.push({
    version,
    author,
    changeNote,
    filePath,
    sha256,
    createdAt: now,
  });

  const asset: ResourceAsset = {
    id,
    kind,
    title,
    currentVersion: version,
    revisions,
    license,
    updatedAt: now,
  };
  return db.upsertResourceAsset(asset);
}

export function diffResourceRevisions(
  asset: ResourceAsset,
  fromVer: string,
  toVer: string,
): {
  assetId: string;
  fromVersion: string;
  toVersion: string;
  addedLines: string[];
  removedLines: string[];
  plainSummary: string;
} {
  const fromRev = asset.revisions.find(r => r.version === fromVer);
  const toRev = asset.revisions.find(r => r.version === toVer);
  if (!fromRev || !toRev) {
    throw new DirectorError(404, `未找到要对比的资源版本（${fromVer} / ${toVer}）`);
  }
  const fromLines = existsSync(fromRev.filePath) ? readFileSync(fromRev.filePath, 'utf8').split(/\r?\n/u) : [];
  const toLines = existsSync(toRev.filePath) ? readFileSync(toRev.filePath, 'utf8').split(/\r?\n/u) : [];

  const fromSet = new Set(fromLines);
  const toSet = new Set(toLines);
  const removedLines = fromLines.filter(line => line.length > 0 && !toSet.has(line));
  const addedLines = toLines.filter(line => line.length > 0 && !fromSet.has(line));

  return {
    assetId: asset.id,
    fromVersion: fromVer,
    toVersion: toVer,
    addedLines,
    removedLines,
    plainSummary: `「${asset.title}」从 ${fromVer} 到 ${toVer}：新增 ${String(addedLines.length)} 行，移除 ${String(removedLines.length)} 行。`,
  };
}

export function rollbackResourceAsset(
  db: DirectorDatabase,
  assetsRoot: string,
  assetId: string,
  targetVersion: string,
  author = 'user',
): ResourceAsset {
  const asset = db.getResourceAsset(assetId);
  const targetRev = asset.revisions.find(r => r.version === targetVersion);
  if (!targetRev || !existsSync(targetRev.filePath)) {
    throw new DirectorError(404, `未找到可回退的目标版本文件: ${targetVersion}`);
  }
  const content = readFileSync(targetRev.filePath, 'utf8');
  return saveResourceRevision(db, assetsRoot, {
    assetId: asset.id,
    kind: asset.kind,
    title: asset.title,
    author,
    changeNote: `回退自 ${targetVersion}`,
    license: asset.license,
    content,
  });
}

export function claimResourceToProject(
  db: DirectorDatabase,
  project: DirectorProject,
  assetId: string,
  relativeDir = '.jws-resources',
): CopiedResourceMeta {
  const asset = db.getResourceAsset(assetId);
  const currentRev = asset.revisions.find(r => r.version === asset.currentVersion) ?? asset.revisions[asset.revisions.length - 1];
  if (!currentRev || !existsSync(currentRev.filePath)) {
    throw new DirectorError(404, `资源当前版本实体文件缺失: ${assetId}`);
  }

  const targetDir = resolveSafePath(project.cwd, relativeDir.trim() || '.jws-resources');
  mkdirSync(targetDir, { recursive: true });
  const safeBase = asset.title.replace(/[<>:"/\\|?*\s]+/gu, '_').slice(0, 48) || asset.id;
  const targetFileName = `${safeBase}-${currentRev.version}${extname(currentRev.filePath) || '.txt'}`;
  const destPath = resolveSafePath(targetDir, targetFileName);
  copyFileSync(currentRev.filePath, destPath);

  const copiedAt = Date.now();
  const meta: CopiedResourceMeta = {
    id: `copy-${randomUUID().slice(0, 8)}`,
    projectId: project.id,
    localPath: destPath,
    sourceAssetId: asset.id,
    sourceName: asset.title,
    sourceVersion: currentRev.version,
    sourceSha256: currentRev.sha256,
    author: currentRev.author,
    license: asset.license,
    copiedAt,
  };
  writeFileSync(`${destPath}.jws-resource.json`, JSON.stringify(meta, null, 2), 'utf8');
  return db.recordResourceCopy(meta);
}

function detectRepoEngine(dirPath: string): { engine: LocalRepoHealth['engine']; hasTests: boolean } {
  const hasTestsDir = existsSync(join(dirPath, 'test')) || existsSync(join(dirPath, 'tests'));
  if (existsSync(join(dirPath, 'project.godot'))) {
    return { engine: 'godot', hasTests: hasTestsDir };
  }
  if (existsSync(join(dirPath, 'ProjectSettings', 'ProjectVersion.txt'))) {
    return { engine: 'unity', hasTests: hasTestsDir || existsSync(join(dirPath, 'Assets', 'Tests')) };
  }
  try {
    if (readdirSync(dirPath).some(name => name.endsWith('.uproject'))) {
      return { engine: 'unreal', hasTests: hasTestsDir };
    }
  } catch {
    /* ignore */
  }
  if (existsSync(join(dirPath, 'Cargo.toml'))) {
    return { engine: 'rust', hasTests: hasTestsDir };
  }
  if (existsSync(join(dirPath, 'go.mod'))) {
    return { engine: 'go', hasTests: true };
  }
  if (existsSync(join(dirPath, 'pyproject.toml')) || existsSync(join(dirPath, 'requirements.txt'))) {
    return { engine: 'python', hasTests: hasTestsDir };
  }
  const pkgPath = join(dirPath, 'package.json');
  if (existsSync(pkgPath)) {
    let hasScriptTest = hasTestsDir;
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { scripts?: Record<string, string> };
      if (pkg.scripts?.test && !pkg.scripts.test.includes('no test specified')) {
        hasScriptTest = true;
      }
    } catch {
      /* ignore invalid package.json */
    }
    return { engine: 'node', hasTests: hasScriptTest };
  }
  return { engine: 'unknown', hasTests: hasTestsDir };
}

export async function scanLocalRepositories(
  projectsRoot: string,
  db: DirectorDatabase,
): Promise<LocalRepoHealth[]> {
  if (!existsSync(projectsRoot)) return [];
  const registeredByPath = new Map<string, DirectorProject>();
  for (const proj of db.listProjects()) {
    registeredByPath.set(resolve(proj.cwd).toLowerCase(), proj);
  }

  const results: LocalRepoHealth[] = [];
  for (const entry of readdirSync(projectsRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
    const fullPath = join(projectsRoot, entry.name);
    const { engine, hasTests } = detectRepoEngine(fullPath);
    const isGitRepo = existsSync(join(fullPath, '.git'));
    let branch: string | null = null;
    let dirty = false;
    let dirtyCount = 0;

    if (isGitRepo) {
      try {
        branch = (await execGit(fullPath, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
        const status = await execGit(fullPath, ['status', '--porcelain']);
        const lines = status.split(/\r?\n/u).filter(Boolean);
        dirtyCount = lines.length;
        dirty = dirtyCount > 0;
      } catch {
        branch = null;
      }
    }

    const matchedProject = registeredByPath.get(resolve(fullPath).toLowerCase());
    const registeredProjectId = matchedProject?.id ?? null;
    let health: LocalRepoHealth['health'] = 'green';
    const issues: string[] = [];
    if (!isGitRepo) {
      health = 'red';
      issues.push('尚未初始化 Git 仓库');
    } else {
      if (dirty) {
        health = 'yellow';
        issues.push(`${String(dirtyCount)} 处未提交改动`);
      }
      if (!hasTests) {
        if (health === 'green') health = 'yellow';
        issues.push('未检测到自动测试目录/脚本');
      }
    }

    results.push({
      name: basename(fullPath),
      path: fullPath,
      engine,
      isGitRepo,
      branch,
      dirty,
      dirtyCount,
      hasTests,
      registeredProjectId,
      lifecycleStatus: matchedProject ? (matchedProject.lifecycleStatus ?? 'active') : null,
      health,
      summary: issues.length === 0 ? 'Git 基线干净且具备测试配置，随时可派单' : issues.join('；'),
    });
  }

  return results.sort((a, b) => a.name.localeCompare(b.name));
}

export async function inspectExistingRepository(dirPath: string): Promise<{
  engine: LocalRepoHealth['engine'];
  hasTests: boolean;
  detectedTestCommand: string;
  isGitRepo: boolean;
  branch: string | null;
  dirty: boolean;
  dirtyCount: number;
  topEntries: string[];
  recentCommits: string[];
}> {
  const { engine, hasTests } = detectRepoEngine(dirPath);
  const topEntries = readdirSync(dirPath, { withFileTypes: true })
    .map(e => (e.isDirectory() ? `${e.name}/` : e.name))
    .filter(name => name !== '.git/' && name !== 'node_modules/')
    .slice(0, 20);

  let detectedTestCommand = 'node --test';
  if (engine === 'python') {
    detectedTestCommand = 'pytest';
  } else if (engine === 'rust') {
    detectedTestCommand = 'cargo test';
  } else if (engine === 'go') {
    detectedTestCommand = 'go test ./...';
  } else if (engine === 'godot') {
    detectedTestCommand = 'godot --headless --quit';
  } else if (engine === 'node') {
    const pkgPath = join(dirPath, 'package.json');
    if (existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { scripts?: Record<string, string> };
        const script = pkg.scripts?.test?.trim();
        if (script && !script.includes('no test specified')) {
          detectedTestCommand = 'npm test';
        }
      } catch {
        /* ignore malformed package.json */
      }
    }
  }

  const isGitRepo = existsSync(join(dirPath, '.git'));
  let branch: string | null = null;
  let dirty = false;
  let dirtyCount = 0;
  let recentCommits: string[] = [];

  if (isGitRepo) {
    try {
      branch = (await execGit(dirPath, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
      const status = await execGit(dirPath, ['status', '--porcelain']);
      const lines = status.split(/\r?\n/u).filter(Boolean);
      dirtyCount = lines.length;
      dirty = dirtyCount > 0;
    } catch {
      branch = null;
    }
    try {
      const logOut = await execGit(dirPath, ['log', '-n', '3', '--pretty=format:%h %s']);
      recentCommits = logOut
        .split(/\r?\n/u)
        .map(line => line.trim())
        .filter(Boolean);
    } catch {
      recentCommits = [];
    }
  }

  return {
    engine,
    hasTests,
    detectedTestCommand,
    isGitRepo,
    branch,
    dirty,
    dirtyCount,
    topEntries,
    recentCommits,
  };
}

export async function initLocalGitRepository(
  projectsRoot: string,
  jwsRoot: string,
  dirPath: string,
): Promise<{ path: string; branch: string; initialCommitSha: string }> {
  const target = resolve(dirPath.trim());
  if (!isAllowedProjectPath(target, projectsRoot, jwsRoot) || !existsSync(target)) {
    throw new DirectorError(400, `无效或未授权的项目目录: ${dirPath}`);
  }

  if (!existsSync(join(target, '.git'))) {
    await execGit(target, ['init', '-b', 'main']);
  }
  const gitignorePath = join(target, '.gitignore');
  if (!existsSync(gitignorePath)) {
    writeFileSync(gitignorePath, 'node_modules/\ndist/\n.env\n.jws-resources/\n', 'utf8');
  }
  try {
    const existingHead = (await execGit(target, ['rev-parse', '--verify', 'HEAD'])).trim();
    const branch = (await execGit(target, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
    return { path: target, branch, initialCommitSha: existingHead };
  } catch {
    await execGit(target, ['config', 'user.email', 'jws@local']);
    await execGit(target, ['config', 'user.name', 'JwsWorkbench']);
    await execGit(target, ['add', '-A']);
    await execGit(target, ['commit', '--allow-empty', '-m', 'chore: init Jws baseline']);
    const initialCommitSha = (await execGit(target, ['rev-parse', 'HEAD'])).trim();
    const branch = (await execGit(target, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
    return { path: target, branch, initialCommitSha };
  }
}

const SKILL_KEYWORD_HINTS: Array<{ skill: string; pattern: RegExp }> = [
  { skill: 'godot-2d-movement', pattern: /移动|跳跃|斜坡|platformer|2d/iu },
  { skill: 'godot-physics', pattern: /物理|碰撞|射线|raycast/iu },
  { skill: 'godot-ui-control', pattern: /界面|ui|hud|血条|菜单/iu },
  { skill: 'godot-audio', pattern: /音频|音效|bgm|声音/iu },
  { skill: 'godot-shaders', pattern: /shader|着色器|特效/iu },
  { skill: 'godot-gdscript-headless-testing', pattern: /测试|单测|验收|headless/iu },
  { skill: 'unity-navmesh', pattern: /寻路|navmesh|巡逻/iu },
  { skill: 'unity-physics', pattern: /物理|碰撞|rigidbody/iu },
  { skill: 'unity-input-system', pattern: /输入|按键|手柄/iu },
  { skill: 'threejs-gltf-loading', pattern: /gltf|glb|模型|动画/iu },
  { skill: 'threejs-materials-lighting', pattern: /光照|阴影|材质|pbr/iu },
  { skill: 'game-ai', pattern: /ai|敌人|怪物|僵尸|追击|巡逻/iu },
  { skill: 'ai-behavior-trees-utility-ai', pattern: /行为树|效用|状态机|打分/iu },
  { skill: 'procedural-gen', pattern: /随机|程序化|地牢|波次|刷怪/iu },
  { skill: 'game-ui-ux', pattern: /ui|hud|血条|菜单|交互|安全区/iu },
  { skill: 'game-feel', pattern: /手感|震动|打击感|反馈/iu },
  { skill: 'audio-design', pattern: /音频|音效|混音|bgm/iu },
  { skill: 'shader-programming', pattern: /shader|着色器|后处理/iu },
  { skill: 'save-systems', pattern: /存档|持久化|sqlite|读档/iu },
  { skill: 'performance-optimization', pattern: /性能|压测|帧率|卡顿|优化/iu },
  { skill: 'steam-publish', pattern: /steam|steamsdk|商店/iu },
  { skill: 'itch-publish', pattern: /itch|butler|网页发布/iu },
  { skill: 'oil-ui', pattern: /ui|界面设计|视觉|排版|后台|页面美化|设计稿/iu },
  { skill: 'design-taste-frontend', pattern: /前端|落地页|重构|组件|样式|网站/iu },
  { skill: 'diagram-craft', pattern: /架构图|系统图|时序图|画图|svg/iu },
  { skill: 'seecode', pattern: /流程图|可视化|图表|结构图/iu },
  { skill: 'agent-reach', pattern: /网页抓取|小红书|b站|bilibili|twitter|reddit|github|检索/iu },
  { skill: 'tldr', pattern: /总结|提炼|摘要|简报/iu },
  { skill: 'rundown', pattern: /进度|状态更新|站会|清单/iu },
  { skill: 'credentials', pattern: /密钥|凭据|token|api[_\s]?key|安全|审计/iu },
  { skill: 'uv', pattern: /python|uv|pip|虚拟环境|脚本/iu },
];

function selectRelevantSkills(skills: string[], taskText: string, limit = 4): string[] {
  if (skills.length === 0) return [];
  const lower = taskText.toLowerCase();
  const scored = skills.map((skill, idx) => {
    let score = 0;
    const parts = skill.toLowerCase().split('-').filter(p => p.length >= 2);
    for (const part of parts) {
      if (lower.includes(part)) score += 2;
    }
    for (const hint of SKILL_KEYWORD_HINTS) {
      if (hint.skill === skill && hint.pattern.test(taskText)) {
        score += 3;
      }
    }
    return { skill, score, idx };
  });
  scored.sort((a, b) => b.score - a.score || a.idx - b.idx);
  const picked = scored.filter(s => s.score > 0).slice(0, limit).map(s => s.skill);
  return picked.length > 0 ? picked : skills.slice(0, Math.min(3, limit));
}

export type AgentExecutionTrack = 'readonly_design' | 'readonly_qa' | 'code_engineering';

export function resolveAgentExecutionTrack(agent: AgentManifest): AgentExecutionTrack {
  if (!agent.permissionCap.canWriteCode) {
    return agent.category === 'qa' ? 'readonly_qa' : 'readonly_design';
  }
  return 'code_engineering';
}

export function describeAgentRoleBoundary(agent: AgentManifest): string {
  const track = resolveAgentExecutionTrack(agent);
  if (track === 'readonly_design') {
    return `【只读规划/设计轨】你属于「${agent.name}」（只读无代码写权限），只产出结构化契约、架构方案、接口字段约定或调研结论，严禁修改仓库源码或伪造代码已落地的结论。`;
  }
  if (track === 'readonly_qa') {
    return `【只读独立验收轨】你属于「${agent.name}」（只读无代码写权限），只基于自动化测试日志与工作区实际改动对照冻结清单逐条核验，明确给出 PASS 或 REWORK，严禁擅改源码或测试。`;
  }

  const boundaryById: Record<string, string> = {
    'dev-ui-design': '聚焦信息架构、视觉层级、CSS/设计系统变量与页面布局组件，不擅自改动后端存储或鉴权逻辑。',
    'dev-frontend-ui': '聚焦前端交互组件、状态管理、API 联调与界面容错体验，不越界重写后端核心业务。',
    'dev-backend-arch': '聚焦数据模型、SQLite/存储事务、服务端 API 路由与并发安全，不擅自改动无关前端样式。',
    'qa-test-security': '聚焦补充自动化单测/回归测试、边界容错校验与安全审计加固，不破坏既定业务契约，且严禁篡改或跳过受保护测试。',
    'dev-gameplay-ai': '聚焦游戏 AI 状态机/行为树、关卡数值、碰撞手感与规则循环，遵守既定引擎与接口契约。',
    'dev-tech-art-audio': '聚焦着色器 Shader、美术资产整合、粒子特效与音频总线混音，不越界改动核心服务架构。',
    'dev-desktop-node': '聚焦桌面端壳层、Node 工具链与 CLI 脚本实现，守住本机路径与进程安全边界。',
    'dev-python-ai': '聚焦 Python 脚本、FastAPI 服务与 AI 工作流封装，保证依赖隔离与输出可验证。',
    'ops-release': '聚焦构建配置、打包导出、依赖完整性检查与发布清单校验，不引入未约定业务功能。',
  };
  const specific =
    boundaryById[agent.id] ??
    `严格围绕「${agent.name}」岗位职责在隔离 Worktree 内改动相关源码并补齐自测，严禁篡改受保护测试。`;
  return `【工程开发轨 · ${agent.name}】${specific}`;
}

export function recommendAgentForTask(
  agents: AgentManifest[],
  taskText: string,
  projectHint = '',
  flowKind?: FlowKind,
): { agent: AgentManifest; matchedSkills: string[]; reason: string } {
  const findAgent = (id: string): AgentManifest | undefined => agents.find(a => a.id === id);
  const fallbackDev = findAgent('dev-builtin') ?? agents[0]!;
  const combined = `${projectHint}\n${taskText}`;

  const rules: Array<{ id: string; pattern: RegExp; reason: string }> = [
    { id: 'ops-release', pattern: /打包|导出|steam|itch|构建体积|安装包|上架发布|发布清单|上线门禁/iu, reason: '命中构建打包与发行发布职责' },
    { id: 'qa-readonly', pattern: /只读验收|独立验收|回归验收|终验核对|终验/iu, reason: '命中独立只读验收审查职责' },
    {
      id: 'qa-test-security',
      pattern: /压力测试|性能测试|压测|安全审计|漏洞扫描|注入测试|补充单测|自动化测试|边界校验|回归用例|单测加固|全量回归/iu,
      reason: '命中自动化测试与安全审计工程职责',
    },
    {
      id: 'research-intel',
      pattern: /全网检索|抓帖|小红书|b站|twitter|reddit|情报搜集|竞品追踪/iu,
      reason: '命中全网情报检索与数据整理职责',
    },
    { id: 'researcher-builtin', pattern: /调研|选型|方案对比|可行性评估|只读排查/iu, reason: '命中只读技术调研职责' },
    {
      id: 'docs-architect',
      pattern: /(?:架构图|时序图|规格书|技术文档|需求文档|概要设计|简报总结|提炼要点|接口契约|联调协议|数据结构约定|蓝图契约)(?!.*(?:编写代码|写接口|实现功能))/iu,
      reason: '命中架构制图与技术文档撰写职责',
    },
    {
      id: 'ops-data-office',
      pattern: /(?:excel|xlsx|csv|对账|数据清洗|报销|巡检)(?!.*(?:python|fastapi|脚本|编写|开发|接口|代码|工具))/iu,
      reason: '命中数据治理与办公流转职责',
    },
    {
      id: 'design-systems',
      pattern: /(?:策划|gdd|关卡设计|数值表|剧情设定|需求拆解|验收契约冻结)(?!.*(?:开发|编写代码|实现接口|写脚本))/iu,
      reason: '命中策划与关卡数值设计职责',
    },
    { id: 'dev-tech-art-audio', pattern: /shader|着色器|粒子|特效|美术资源|像素|贴图|音频|音效|bgm|配乐|混音|视听/iu, reason: '命中着色器/美术/音频专项开发' },
    { id: 'dev-gameplay-ai', pattern: /行为树|寻路|ai敌人|怪物|僵尸|波次|刷怪|肉鸽|roguelike|塔防|fps|卡牌|rpg|程序化生成|数值调优|手感调优/iu, reason: '命中游戏 AI 与玩法系统开发' },
    {
      id: 'dev-ui-design',
      pattern: /管理后台|后台界面|网页设计|落地页|视觉重塑|设计系统|ui美化|ui设计|前端重做|信息架构|视觉组件|样式配色|排版/iu,
      reason: '命中 UI 视觉与 Web 前端设计工程职责',
    },
    { id: 'dev-frontend-ui', pattern: /前端|界面|ui|hud|血条|菜单|弹窗|按钮|交互|对话系统|react|css|组件|页面|画布|联调/iu, reason: '命中前端界面与 HUD 交互开发' },
    { id: 'dev-python-ai', pattern: /python|fastapi|langchain|大模型|agent工作流|ai脚本|\buv\b|爬虫/iu, reason: '命中 Python 与 AI 工作流开发栈' },
    { id: 'dev-desktop-node', pattern: /electron|桌面端|桌面应用|命令行|\bcli\b|node\.?js|工具链/iu, reason: '命中桌面端与 Node 工具链开发栈' },
    { id: 'dev-backend-arch', pattern: /后端|接口|api|数据库|sqlite|存档|持久化|联机|同步|服务端|并发|数据模型|权限|鉴权|状态流转/iu, reason: '命中后端接口与存储性能开发' },
    { id: 'dev-web-3d', pattern: /three\.?js|webgl|webgpu|gltf|glb|3d场景|三维/iu, reason: '命中 Web 3D 图形开发栈' },
    { id: 'dev-web-2d', pattern: /phaser|pixijs|pixi\.js|html5\s*2d|canvas游戏/iu, reason: '命中 Web 2D 游戏开发栈' },
    { id: 'dev-godot', pattern: /godot|gdscript|\.tscn/iu, reason: '命中 Godot 引擎开发栈' },
    { id: 'dev-unity', pattern: /unity|csharp|c#|navmesh|scriptableobject/iu, reason: '命中 Unity 引擎 C# 开发栈' },
    { id: 'dev-unreal', pattern: /unreal|ue5|蓝图|blueprint|niagara|uproperty/iu, reason: '命中 Unreal 5 引擎开发栈' },
    { id: 'dev-indie-runtime', pattern: /bevy|ebitengine|love2d|pygame|defold|roblox|luau/iu, reason: '命中轻量跨平台引擎栈' },
  ];

  let chosen: AgentManifest | undefined;
  let reason = '匹配通用全栈开发岗位';

  for (const rule of rules) {
    if (rule.pattern.test(taskText)) {
      chosen = findAgent(rule.id);
      if (chosen) {
        reason = rule.reason;
        break;
      }
    }
  }

  if (!chosen && projectHint.trim()) {
    const engineRules: Array<{ id: string; pattern: RegExp; reason: string }> = [
      { id: 'dev-godot', pattern: /godot|gdscript/iu, reason: '按项目 Godot 技术栈匹配引擎开发岗' },
      { id: 'dev-unity', pattern: /unity|csharp/iu, reason: '按项目 Unity 技术栈匹配引擎开发岗' },
      { id: 'dev-unreal', pattern: /unreal|ue5/iu, reason: '按项目 Unreal 技术栈匹配引擎开发岗' },
      { id: 'dev-web-3d', pattern: /three\.?js|webgl|webgpu/iu, reason: '按项目 Three.js 技术栈匹配图形开发岗' },
      { id: 'dev-web-2d', pattern: /phaser|pixijs/iu, reason: '按项目 Web 2D 技术栈匹配前端游戏岗' },
      { id: 'dev-indie-runtime', pattern: /bevy|ebitengine|love2d|pygame|defold|roblox/iu, reason: '按项目轻量引擎技术栈匹配开发岗' },
    ];
    for (const rule of engineRules) {
      if (rule.pattern.test(combined)) {
        chosen = findAgent(rule.id);
        if (chosen) {
          reason = rule.reason;
          break;
        }
      }
    }
  }

  if (!chosen && flowKind) {
    const kindFallbackMap: Partial<Record<FlowKind, { ids: string[]; reason: string }>> = {
      blueprint: { ids: ['docs-architect', 'design-systems'], reason: '按蓝图契约 Flow 匹配架构/设计岗位' },
      research: { ids: ['researcher-builtin', 'research-intel'], reason: '按调研 Flow 匹配只读调研岗位' },
      frontend: { ids: ['dev-frontend-ui', 'dev-ui-design'], reason: '按前端 Flow 匹配前端交互岗位' },
      backend: { ids: ['dev-backend-arch', 'dev-desktop-node'], reason: '按后端 Flow 匹配后端架构岗位' },
      gameplay: { ids: ['dev-gameplay-ai', 'dev-godot', 'dev-unity', 'dev-web-2d'], reason: '按玩法 Flow 匹配玩法系统岗位' },
      art_audio: { ids: ['dev-tech-art-audio', 'dev-ui-design'], reason: '按视听 Flow 匹配美术与音频岗位' },
      qa: { ids: ['qa-readonly', 'qa-test-security'], reason: '按质量验收 Flow 匹配 QA 岗位' },
      release: { ids: ['ops-release', 'dev-backend-arch'], reason: '按发布 Flow 匹配打包发布岗位' },
    };
    const fallbackRule = kindFallbackMap[flowKind];
    if (fallbackRule) {
      for (const candidateId of fallbackRule.ids) {
        const hit = findAgent(candidateId);
        if (hit) {
          chosen = hit;
          reason = fallbackRule.reason;
          break;
        }
      }
    }
  }

  const agent = chosen ?? fallbackDev;
  return {
    agent,
    matchedSkills: selectRelevantSkills(agent.skills, `${projectHint} ${taskText}`),
    reason,
  };
}

export function resolveAgentSkillContext(
  jwsRoot: string,
  hubDataDir: string,
  manifest: AgentManifest,
  nodeSkills: string[] = [],
  taskText = '',
  maxSkills = 4,
  globalSkillsRoot = join(homedir(), '.agents', 'skills'),
): {
  loadedSkills: LoadedSkillExcerpt[];
  missingSkills: string[];
  promptBlock: string;
} {
  const mergedIds: string[] = [];
  for (const id of [...nodeSkills, ...manifest.skills]) {
    const clean = id.trim();
    if (clean && !mergedIds.includes(clean)) mergedIds.push(clean);
  }
  const orderedIds = taskText.trim()
    ? [
        ...selectRelevantSkills(mergedIds, taskText, maxSkills),
        ...mergedIds.filter(id => !selectRelevantSkills(mergedIds, taskText, maxSkills).includes(id)),
      ]
    : mergedIds;

  const targetIds = orderedIds.slice(0, Math.max(1, maxSkills));
  const loadedSkills: LoadedSkillExcerpt[] = [];
  const missingSkills: string[] = [];

  for (const id of targetIds) {
    const candidates: Array<{ source: 'local' | 'authored'; file: string }> = [
      { source: 'local', file: join(jwsRoot, '.agents', 'skills', id, 'SKILL.md') },
      { source: 'authored', file: join(hubDataDir, 'authored-skills', id, 'SKILL.md') },
      ...(globalSkillsRoot ? [{ source: 'local' as const, file: join(globalSkillsRoot, id, 'SKILL.md') }] : []),
    ];
    let hit = false;
    for (const candidate of candidates) {
      if (!existsSync(candidate.file)) continue;
      const raw = readFileSync(candidate.file, 'utf8');
      const meta = parseSkillFrontmatter(raw, id);
      const body = raw.replace(/^---[\s\S]*?---/u, '').trim().replace(/\n{3,}/gu, '\n\n');
      const excerpt = body.length > 900 ? `${body.slice(0, 900)}...` : body;
      loadedSkills.push({
        id,
        name: meta.name,
        source: candidate.source,
        sha256: hashContent(raw),
        excerpt,
      });
      hit = true;
      break;
    }
    if (!hit) missingSkills.push(id);
  }

  const promptBlock =
    loadedSkills.length === 0
      ? ''
      : [
          `【岗位专精技能规范 (${manifest.name} · v${manifest.version})】`,
          ...loadedSkills.map(
            s => `### Skill: ${s.id} (${s.name})\n${s.excerpt}`,
          ),
        ].join('\n\n');

  return { loadedSkills, missingSkills, promptBlock };
}
