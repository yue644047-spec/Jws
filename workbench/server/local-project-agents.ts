import { spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';

export interface LocalProjectSkillSummary {
  id: string;
  name: string;
  filePath: string;
  excerpt: string;
}

export interface LocalProjectAgentInfo {
  id: string;
  name: string;
  cwd: string;
  hasAgentsDoc: boolean;
  agentsDocPath: string | null;
  skills: string[];
  scripts: string[];
  summary: string;
}

export interface LocalProjectAgentDetail extends LocalProjectAgentInfo {
  agentsDocContent: string;
  readmeExcerpt: string;
  skillDetails: LocalProjectSkillSummary[];
}

function safeReadUtf8(filePath: string, maxChars = 12_000): string {
  try {
    const raw = readFileSync(filePath, 'utf8');
    return raw.length > maxChars ? `${raw.slice(0, maxChars)}\n...[已截断]` : raw;
  } catch {
    return '';
  }
}

function findAgentsDoc(projectDir: string): string | null {
  const candidates = [
    join(projectDir, 'AGENTS.md'),
    join(projectDir, 'agents.md'),
    join(projectDir, 'AGENT.md'),
    join(projectDir, 'agent.md'),
  ];
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    try {
      const st = statSync(candidate);
      if (st.isFile()) return candidate;
      if (st.isDirectory()) {
        const entries = readdirSync(candidate, { withFileTypes: true })
          .filter(e => e.isFile() && e.name.toLowerCase().endsWith('.md'))
          .sort((a, b) => a.name.localeCompare(b.name));
        if (entries.length > 0) return join(candidate, entries[0]!.name);
      }
    } catch {
      // ignore unreadable path
    }
  }
  return null;
}

function scanProjectSkills(projectDir: string): LocalProjectSkillSummary[] {
  const skillsDir = join(projectDir, '.agents', 'skills');
  if (!existsSync(skillsDir)) return [];
  const results: LocalProjectSkillSummary[] = [];
  try {
    const entries = readdirSync(skillsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const skillFile = join(skillsDir, entry.name, 'SKILL.md');
      if (!existsSync(skillFile)) continue;
      const raw = safeReadUtf8(skillFile, 3000);
      const nameMatch = /^name:\s*(.+)$/mu.exec(raw);
      const body = raw.replace(/^---[\s\S]*?---/u, '').trim().replace(/\n{3,}/gu, '\n\n');
      results.push({
        id: entry.name,
        name: nameMatch?.[1]?.trim().replace(/^["']|["']$/gu, '') || entry.name,
        filePath: skillFile,
        excerpt: body.length > 1200 ? `${body.slice(0, 1200)}...` : body,
      });
    }
  } catch {
    return [];
  }
  return results;
}

function listProjectEntryScripts(projectDir: string): string[] {
  try {
    return readdirSync(projectDir, { withFileTypes: true })
      .filter(e => e.isFile() && /\.(?:cmd|bat|ps1|sh)$/iu.test(e.name))
      .map(e => e.name)
      .sort((a, b) => a.localeCompare(b))
      .slice(0, 12);
  } catch {
    return [];
  }
}

function extractSummaryFromMarkdown(md: string): string {
  if (!md.trim()) return '';
  const lines = md
    .split(/\r?\n/u)
    .map(l => l.trim())
    .filter(l => l && !l.startsWith('```') && !l.startsWith('|') && !l.startsWith('---'));
  const identityIdx = lines.findIndex(l => /^##\s*.*(?:身份|角色|定位)/u.test(l));
  if (identityIdx >= 0 && lines[identityIdx + 1]) {
    return lines[identityIdx + 1]!.replace(/^#+\s*/u, '').slice(0, 180);
  }
  const heading = lines.find(l => l.startsWith('# '))?.replace(/^#\s+/u, '') ?? '';
  const body = lines.find(l => !l.startsWith('#') && !l.startsWith('>')) ?? '';
  return [heading, body].filter(Boolean).join(' — ').slice(0, 180);
}

export function resolveLocalProjectDir(projectsRoot: string, target: string): string {
  const clean = target.trim();
  if (!clean || /[\\/:*?"<>|]/u.test(clean) || clean === '.' || clean === '..' || clean.includes('..')) {
    throw new Error(`本地项目标识不合法：${target}`);
  }
  const rootReal = existsSync(projectsRoot) ? realpathSync(projectsRoot) : resolve(projectsRoot);
  const candidate = resolve(rootReal, clean);
  if (!existsSync(candidate)) {
    throw new Error(`在 ${projectsRoot} 下未找到本地项目：${clean}`);
  }
  const realCandidate = realpathSync(candidate);
  const rootPrefix = rootReal.endsWith('\\') || rootReal.endsWith('/') ? rootReal : `${rootReal}${process.platform === 'win32' ? '\\' : '/'}`;
  if (realCandidate.toLowerCase() !== rootReal.toLowerCase() && !realCandidate.toLowerCase().startsWith(rootPrefix.toLowerCase())) {
    throw new Error(`目标目录越过了允许的项目根目录：${clean}`);
  }
  if (!statSync(realCandidate).isDirectory()) {
    throw new Error(`目标路径不是目录：${clean}`);
  }
  return realCandidate;
}

export function discoverLocalProjectAgents(
  projectsRoot: string,
  options: { includeAll?: boolean } = {},
): LocalProjectAgentInfo[] {
  if (!projectsRoot || !existsSync(projectsRoot)) return [];
  const entries = readdirSync(projectsRoot, { withFileTypes: true })
    .filter(e => e.isDirectory() && !e.name.startsWith('.') && !e.name.startsWith('_') && e.name !== 'node_modules')
    .sort((a, b) => a.name.localeCompare(b.name));

  const results: LocalProjectAgentInfo[] = [];
  for (const entry of entries) {
    const dir = join(projectsRoot, entry.name);
    const agentsDocPath = findAgentsDoc(dir);
    const skillDetails = scanProjectSkills(dir);
    const hasAgentsDoc = Boolean(agentsDocPath);
    if (!options.includeAll && !hasAgentsDoc && skillDetails.length === 0) {
      continue;
    }
    const scripts = listProjectEntryScripts(dir);
    const agentsText = agentsDocPath ? safeReadUtf8(agentsDocPath, 2000) : '';
    const readmePath = join(dir, 'README.md');
    const readmeText = existsSync(readmePath) ? safeReadUtf8(readmePath, 1500) : '';
    const summary =
      extractSummaryFromMarkdown(agentsText) ||
      extractSummaryFromMarkdown(readmeText) ||
      `本地项目目录 ${entry.name}`;

    results.push({
      id: entry.name,
      name: basename(dir),
      cwd: dir,
      hasAgentsDoc,
      agentsDocPath,
      skills: skillDetails.map(s => s.id),
      scripts,
      summary,
    });
  }
  return results;
}

export function inspectLocalProjectAgent(projectsRoot: string, target: string): LocalProjectAgentDetail {
  const dir = resolveLocalProjectDir(projectsRoot, target);
  const agentsDocPath = findAgentsDoc(dir);
  const agentsDocContent = agentsDocPath ? safeReadUtf8(agentsDocPath, 12_000) : '';
  const readmePath = join(dir, 'README.md');
  const readmeExcerpt = existsSync(readmePath) ? safeReadUtf8(readmePath, 4_000) : '';
  const skillDetails = scanProjectSkills(dir);
  const scripts = listProjectEntryScripts(dir);
  const summary =
    extractSummaryFromMarkdown(agentsDocContent) ||
    extractSummaryFromMarkdown(readmeExcerpt) ||
    `本地项目目录 ${basename(dir)}`;

  return {
    id: basename(dir),
    name: basename(dir),
    cwd: dir,
    hasAgentsDoc: Boolean(agentsDocPath),
    agentsDocPath,
    skills: skillDetails.map(s => s.id),
    scripts,
    summary,
    agentsDocContent,
    readmeExcerpt,
    skillDetails,
  };
}

export function buildLocalAgentSystemPrompt(detail: LocalProjectAgentDetail, readOnly: boolean): string {
  const sections = [
    `你是被 Jws 总控通过 MCP/本地项目网关唤醒的专职本地 Agent，当前工作目录为：${detail.cwd}（项目：${detail.id}）。`,
    readOnly
      ? '【运行模式：严格只读】本次唤醒仅允许检查、分析、读取文件或产出建议，禁止修改或覆盖任何本地文件。'
      : `【运行模式：受控执行】你只能在 ${detail.cwd} 目录内按该项目规矩读写文件或运行本项目的命令脚本，严禁修改其他项目目录。`,
    detail.agentsDocContent ? `## 本项目工作约定（AGENTS.md）\n${detail.agentsDocContent}` : '',
    detail.skillDetails.length > 0
      ? [
          '## 本项目专属技能规范（SKILL.md）',
          ...detail.skillDetails.slice(0, 4).map(s => `### ${s.id} (${s.name})\n${s.excerpt}`),
        ].join('\n\n')
      : '',
    !detail.agentsDocContent && detail.readmeExcerpt ? `## 项目说明（README.md 摘录）\n${detail.readmeExcerpt}` : '',
    '请始终使用简体中文，基于真实读取或执行的工具结果汇报结论、产出文件路径与关键数据，不得编造。',
  ];
  return sections.filter(Boolean).join('\n\n');
}

export interface LocalProjectIntentMatch {
  agent: LocalProjectAgentInfo;
  score: number;
  matchedKeywords: string[];
}

const DOMAIN_SYNONYMS: Array<{ idPattern: RegExp; keywords: string[] }> = [
  { idPattern: /resume|cv|简历/iu, keywords: ['简历', '求职', '投递', '岗位匹配', '项目经历', 'resume', 'jd'] },
  { idPattern: /bid|tender|标书|投标/iu, keywords: ['标书', '投标', '招标', '招投标', '应标', '合规文档', 'bid'] },
  { idPattern: /ai2write|公文/iu, keywords: ['公文', '发文', '请示', '函件', '批复', '红头文件'] },
  { idPattern: /baoxiao|报销/iu, keywords: ['报销', '发票', '差旅费', '报销单'] },
  { idPattern: /interview|面试/iu, keywords: ['面试', '模拟面试', '面试题', '八股'] },
  { idPattern: /novel|小说/iu, keywords: ['小说', '写小说', '章节', '大纲', '网文'] },
  { idPattern: /shortvideo|drama|comic|短视频|漫剧/iu, keywords: ['短视频', '漫剧', '剧本', '分镜', '剧组', '剪辑', '出片'] },
  { idPattern: /destiny|命理/iu, keywords: ['命理', '八字', '排盘', '紫微', '卦象'] },
  { idPattern: /vestra|三坑|汉服|lo裙/iu, keywords: ['三坑', '汉服', 'lo裙', '洛丽塔', 'jk制服', '概念图', 'vestra'] },
  { idPattern: /stock|crypto|trade/iu, keywords: ['行情', '股票', '币圈', '持仓', '复盘'] },
];

const ZH_STOP_WORDS = new Set([
  '工作区', '约定', '目录', '项目', '系统', '本地', '这个', '你的', '身份', '目标', '负责', '一个', '使用',
  '本文件', '会话', '开发', '代码', '文件', '工具', '平台', '自动', '智能', '生成', '管理', '服务', '数据',
  '当前', '支持', '核心', '功能', '实现', '说明', '文档', '方式', '规则', '流程', '架构', '方案', '内容',
  '帮我', '写一', '一份', '一下', '看看', '处理', '进行', '相关', '问题', '可以', '需要', '基于', '用于',
]);

function extractZhBigrams(text: string): string[] {
  const spans = text.match(/[\u4e00-\u9fa5]{2,}/gu) ?? [];
  const out = new Set<string>();
  for (const span of spans) {
    if (span.length <= 4 && !ZH_STOP_WORDS.has(span)) {
      out.add(span);
    }
    for (let i = 0; i <= span.length - 2; i++) {
      const bi = span.slice(i, i + 2);
      if (!ZH_STOP_WORDS.has(bi)) out.add(bi);
    }
  }
  return Array.from(out);
}

function extractAgentKeywords(agent: LocalProjectAgentInfo): { strong: string[]; weak: string[] } {
  const strong = new Set<string>();
  const weak = new Set<string>();
  const lowerId = agent.id.toLowerCase();
  if (lowerId.length >= 2) strong.add(lowerId);
  for (const bi of extractZhBigrams(agent.id)) {
    strong.add(bi);
  }
  for (const group of DOMAIN_SYNONYMS) {
    if (group.idPattern.test(agent.id) || group.idPattern.test(agent.summary)) {
      for (const kw of group.keywords) strong.add(kw.toLowerCase());
    }
  }
  for (const sk of agent.skills) {
    for (const part of sk.toLowerCase().split(/[-_\s]+/u)) {
      if (part.length >= 3 && part !== 'optimizer' && part !== 'agent' && part !== 'skill') {
        strong.add(part);
      }
    }
  }
  // 从 AGENTS.md / README 摘要里提取前 60 字的核心领域双字词作为通用泛化特征（免硬编码适配任意新项目）
  const headSummary = agent.summary.slice(0, 60);
  for (const bi of extractZhBigrams(headSummary)) {
    if (!strong.has(bi)) weak.add(bi);
  }
  return { strong: Array.from(strong), weak: Array.from(weak) };
}

export function matchLocalProjectAgentIntents(
  projectsRoot: string,
  userText: string,
  currentCwd?: string,
  limit = 3,
): LocalProjectIntentMatch[] {
  const cleanText = userText.trim().toLowerCase();
  if (!cleanText) return [];
  const agents = discoverLocalProjectAgents(projectsRoot, { includeAll: true });
  const currentNorm = currentCwd ? resolve(currentCwd).toLowerCase() : '';

  const matches: LocalProjectIntentMatch[] = [];
  for (const agent of agents) {
    if (currentNorm && resolve(agent.cwd).toLowerCase() === currentNorm) continue;
    const { strong, weak } = extractAgentKeywords(agent);
    const matched: string[] = [];
    let score = 0;

    // 1) 显式提到项目目录名（英文按词边界，中文按包含）
    const isAsciiId = /^[a-z0-9_-]+$/iu.test(agent.id);
    const idHit = isAsciiId
      ? new RegExp(`(?:^|[^a-z0-9_])${agent.id.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}(?:$|[^a-z0-9_])`, 'iu').test(cleanText)
      : cleanText.includes(agent.id.toLowerCase());
    if (idHit) {
      score += 6;
      matched.push(agent.id);
    }

    // 2) 强领域关键词命中
    for (const kw of strong) {
      if (kw === agent.id.toLowerCase()) continue;
      const isAscii = /^[a-z0-9_-]+$/iu.test(kw);
      const hit = isAscii
        ? new RegExp(`(?:^|[^a-z0-9_])${kw.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}(?:$|[^a-z0-9_])`, 'iu').test(cleanText)
        : cleanText.includes(kw);
      if (hit) {
        score += isAscii ? 3 : 4;
        matched.push(kw);
      }
    }

    // 3) 通用摘要词元命中（适配无预设词表的任意新项目；需要命中至少 2 个双字词或叠加已有分）
    let weakHits = 0;
    for (const kw of weak) {
      if (cleanText.includes(kw)) {
        weakHits += 1;
        matched.push(kw);
      }
    }
    if (weakHits >= 2) {
      score += weakHits * 2;
    } else if (weakHits === 1 && score > 0) {
      score += 1;
    }

    // 带 AGENTS.md / 专属技能的专职项目在同等语义下加权优先
    if (score >= 4) {
      if (agent.hasAgentsDoc) score += 2;
      if (agent.skills.length > 0) score += 1;
      matches.push({ agent, score, matchedKeywords: Array.from(new Set(matched)).slice(0, 6) });
    }
  }

  matches.sort((a, b) => b.score - a.score || Number(b.agent.hasAgentsDoc) - Number(a.agent.hasAgentsDoc) || a.agent.id.localeCompare(b.agent.id));
  return matches.slice(0, Math.max(1, limit));
}

export function matchLocalProjectAgentIntent(
  projectsRoot: string,
  userText: string,
  currentCwd?: string,
): LocalProjectIntentMatch | null {
  return matchLocalProjectAgentIntents(projectsRoot, userText, currentCwd, 1)[0] ?? null;
}

export async function runLocalProjectCommand(
  projectsRoot: string,
  target: string,
  command: string,
  options: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<string> {
  const dir = resolveLocalProjectDir(projectsRoot, target);
  const cleanCmd = command.trim();
  if (!cleanCmd || cleanCmd.length > 2000) {
    throw new Error('command 需为 1～2000 字的非空命令');
  }
  const timeoutMs = options.timeoutMs ?? 120_000;
  const output = await new Promise<string>((resolveRun, rejectRun) => {
    if (options.signal?.aborted) {
      rejectRun(new Error('任务已取消'));
      return;
    }
    const isWin = process.platform === 'win32';
    const child = spawn(
      isWin ? 'powershell.exe' : 'sh',
      isWin
        ? [
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            `[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); $OutputEncoding = [Console]::OutputEncoding; ${cleanCmd}`,
          ]
        : ['-lc', cleanCmd],
      { cwd: dir, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let stdout = '';
    let stderr = '';
    let settled = false;
    const cap = 64_000;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill();
      rejectRun(new Error(`命令超时（>${Math.round(timeoutMs / 1000)}s）`));
    }, timeoutMs);
    const onAbort = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill();
      rejectRun(new Error('任务已取消'));
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdout.length < cap) stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < cap) stderr += chunk.toString('utf8');
    });
    child.on('error', err => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      rejectRun(err);
    });
    child.on('close', code => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      const parts = [
        `exit_code: ${String(code ?? -1)}`,
        stdout.trim() ? `stdout:\n${stdout.trim()}` : '',
        stderr.trim() ? `stderr:\n${stderr.trim()}` : '',
      ].filter(Boolean);
      resolveRun(parts.join('\n\n'));
    });
  });
  return output.length > 16_000 ? `${output.slice(0, 16_000)}\n[结果已截断，请缩小范围]` : output;
}
