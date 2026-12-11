import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, matchesGlob, relative } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import type { AgentPlan, QuestionAnswer } from '../shared/plugins.ts';
import type { BrainLike } from './brain-client.ts';
import { parseInputDocument } from './documents.ts';
import { execGit } from './git.ts';
import { confineWorkspacePath, readWorkspaceFile } from './workspace-assets.ts';
import { fetchPublicPage } from './public-web.ts';
import {
  discoverLocalProjectAgents,
  inspectLocalProjectAgent,
  runLocalProjectCommand,
} from './local-project-agents.ts';

export interface AgentToolOutcome { output: string; path?: string; action?: 'write' | 'edit' | 'cmd' }
export interface AgentToolDefinition {
  type: 'function';
  function: { name: string; description: string; parameters: Record<string, unknown> };
}
export interface AgentToolRegistry {
  definitions(): AgentToolDefinition[];
  execute(name: string, argsJson: string): Promise<AgentToolOutcome>;
}
export interface AgentToolContext {
  cwd: string;
  signal?: AbortSignal;
  searchRoots?: string[];
  brain?: BrainLike | null;
  projectId?: string;
  domainId?: string;
  askUser?: (input: Record<string, unknown>) => Promise<QuestionAnswer>;
  updatePlan?: (input: Record<string, unknown>) => AgentPlan;
  projectsRoot?: string;
  delegationDepth?: number;
  invokeLocalAgent?: (input: { target: string; task: string; readOnly?: boolean }) => Promise<string>;
}
export interface RegisteredAgentTool {
  plugin: string;
  definition: AgentToolDefinition;
  execute(args: Record<string, unknown>): Promise<AgentToolOutcome> | AgentToolOutcome;
}
export class AgentCancelledError extends Error {}

export function requiredString(args: Record<string, unknown>, name: string, max = 4000): string {
  const value = args[name];
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw new Error(`${name} 需为 1～${max} 字的文字`);
  return value;
}
export function parseToolArguments(json: string): Record<string, unknown> {
  let args: unknown;
  try { args = JSON.parse(json || '{}'); } catch { throw new Error('工具参数 JSON 解析失败'); }
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('工具参数必须是 JSON 对象');
  return args as Record<string, unknown>;
}
export function boundedOutput(output: string, limit = 16_000): string {
  return output.length > limit ? output.slice(0, limit) + '\n[结果已截断，请缩小范围]' : output;
}
function pathFor(ctx: AgentToolContext, value: unknown = '.'): { absPath: string; relPath: string } {
  if (typeof value !== 'string') throw new Error('path 必须是相对路径');
  return confineWorkspacePath(ctx.cwd, value);
}

export function runAgentShell(command: string, cwd: string, signal?: AbortSignal, timeoutMs = 120_000): Promise<string> {
  return new Promise((resolveRun, rejectRun) => {
    if (signal?.aborted) { rejectRun(new AgentCancelledError('任务已取消')); return; }
    const isWin = process.platform === 'win32';
    const child = spawn(isWin ? 'powershell.exe' : 'sh', isWin
      ? ['-NoProfile', '-NonInteractive', '-Command', `[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); $OutputEncoding = [Console]::OutputEncoding; ${command}`] : ['-lc', command], {
      cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '', stderr = '', settled = false, clipped = false;
    const finish = (error?: Error, code?: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (error) rejectRun(error);
      else resolveRun(boundedOutput(`exitCode=${String(code)}\n${stdout}${stderr ? '\n[stderr]\n' + stderr : ''}${clipped ? '\n[命令输出过长，仅保留末尾]' : ''}`));
    };
    const kill = () => {
      if (!child.pid) return;
      if (isWin) spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      else { try { child.kill('SIGTERM'); } catch { /* Process already exited. */ } }
    };
    const onAbort = () => { kill(); finish(new AgentCancelledError('任务已由用户取消')); };
    const timer = setTimeout(() => { kill(); finish(new Error('命令执行超时')); }, timeoutMs);
    signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout.on('data', chunk => { stdout += String(chunk); clipped ||= stdout.length > 24_000; stdout = stdout.slice(-24_000); });
    child.stderr.on('data', chunk => { stderr += String(chunk); clipped ||= stderr.length > 12_000; stderr = stderr.slice(-12_000); });
    child.once('error', error => finish(error));
    child.once('close', code => finish(undefined, code));
    if (signal?.aborted) onAbort();
  });
}

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.next', '.vite', '__pycache__', '_legacy_archive', 'artifacts', 'data']);
async function searchWorkspace(ctx: AgentToolContext, args: Record<string, unknown>, content: boolean): Promise<AgentToolOutcome> {
  const start = pathFor(ctx, args.path ?? '.');
  if (!statSync(start.absPath).isDirectory()) throw new Error('搜索起点必须是目录');
  const pattern = typeof args.pattern === 'string' ? args.pattern : '**/*';
  if (!pattern || pattern.length > 300 || pattern.includes('..') || /^[\\/]|^[a-z]:/iu.test(pattern)) throw new Error('pattern 需为工作区内的 glob 模式');
  const query = content ? requiredString(args, 'query', 500) : '';
  const needle = args.caseSensitive === true ? query : query.toLowerCase();
  const limit = typeof args.limit === 'number' && Number.isInteger(args.limit) ? Math.max(1, Math.min(200, args.limit)) : 80;
  const results: string[] = [], queue = [start];
  let scanned = 0, totalBytes = 0, stopped = false;
  while (queue.length && !stopped) {
    ctx.signal?.throwIfAborted();
    const dir = queue.shift()!;
    const entries = readdirSync(dir.absPath, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (++scanned > 10_000 || totalBytes > 16_000_000 || results.length >= limit) { stopped = true; break; }
      if (scanned % 100 === 0) { await setImmediate(); ctx.signal?.throwIfAborted(); }
      if (entry.isSymbolicLink()) continue;
      const rel = dir.relPath ? `${dir.relPath}/${entry.name}` : entry.name;
      let target;
      try { target = pathFor(ctx, rel); } catch { continue; }
      if (entry.isDirectory()) { if (!SKIP_DIRS.has(entry.name)) queue.push(target); continue; }
      if (!entry.isFile()) continue;
      const fromStart = relative(start.absPath, target.absPath).replaceAll('\\', '/');
      if (!matchesGlob(fromStart, pattern)) continue;
      if (!content) { results.push(rel); continue; }
      try {
        const size = statSync(target.absPath).size;
        if (size > 300_000) continue;
        totalBytes += size;
        const doc = readWorkspaceFile(ctx.cwd, rel);
        if (doc.isBinary) continue;
        for (const [index, line] of doc.content.split(/\r?\n/u).entries()) {
          if ((args.caseSensitive === true ? line : line.toLowerCase()).includes(needle)) {
            results.push(`${rel}:${index + 1}: ${line.slice(0, 500)}`);
            if (results.length >= limit) { stopped = true; break; }
          }
        }
      } catch { /* A removed or unreadable file is skipped. */ }
    }
  }
  return { output: boundedOutput((results.join('\n') || '未找到匹配结果') + (stopped ? '\n[搜索达到上限，请缩小 path 或 pattern]' : '')) };
}

export function builtinAgentTools(ctx: AgentToolContext): RegisteredAgentTool[] {
  const tools: RegisteredAgentTool[] = [];
  const add = (plugin: string, name: string, description: string, properties: Record<string, unknown>, required: string[], execute: RegisteredAgentTool['execute']) => {
    tools.push({ plugin, definition: { type: 'function', function: { name, description, parameters: { type: 'object', properties, required, additionalProperties: false } } }, execute });
  };
  const path = { type: 'string', description: '工作区内的相对路径' };
  const string = { type: 'string' };
  add('workspace', 'list_dir', '列出工作区内指定目录的文件与子目录', { path }, [], args => {
    const target = pathFor(ctx, args.path ?? '.');
    const entries = readdirSync(target.absPath, { withFileTypes: true }).filter(entry => {
      if (entry.isSymbolicLink()) return false;
      try { pathFor(ctx, join(target.relPath, entry.name)); return true; } catch { return false; }
    });
    return { output: entries.slice(0, 120).map(e => `${e.isDirectory() ? '[dir]' : '[file]'} ${e.name}`).join('\n') + (entries.length > 120 ? '\n[目录结果已截断]' : '') || '（空目录）' };
  });
  add('workspace', 'read_file', '读取工作区内文本文件，返回行号；二进制文档请用 read_document', { path, startLine: { type: 'integer', minimum: 1 }, endLine: { type: 'integer', minimum: 1 } }, ['path'], args => {
    const target = pathFor(ctx, requiredString(args, 'path'));
    const doc = readWorkspaceFile(ctx.cwd, target.relPath);
    if (doc.isBinary) throw new Error('此文件为二进制格式，请使用 read_document');
    const lines = doc.content.split(/\r?\n/u);
    const start = typeof args.startLine === 'number' && Number.isInteger(args.startLine) ? Math.max(1, args.startLine) : 1;
    const end = typeof args.endLine === 'number' && Number.isInteger(args.endLine) ? Math.min(lines.length, args.endLine) : Math.min(lines.length, start + 240);
    return { path: target.relPath, output: boundedOutput(lines.slice(start - 1, end).map((l, i) => `${start + i}: ${l}`).join('\n') + (doc.truncated ? '\n[文件过大，仅加载前 300 KB]' : '')) };
  });
  add('workspace', 'write_file', '写入或覆盖工作区内指定文本文件', { path, content: string }, ['path', 'content'], args => {
    const target = pathFor(ctx, requiredString(args, 'path'));
    if (typeof args.content !== 'string' || args.content.length > 1_000_000) throw new Error('content 必须为不超过 100 万字的文本');
    mkdirSync(dirname(target.absPath), { recursive: true });
    writeFileSync(target.absPath, args.content, 'utf8');
    return { output: `已写入 ${target.relPath}`, path: target.relPath, action: 'write' };
  });
  add('workspace', 'edit_file', '精确替换工作区文件中唯一匹配的一段文本；多处匹配时请提供更多上下文', { path, target: string, replacement: string }, ['path', 'target', 'replacement'], args => {
    const target = pathFor(ctx, requiredString(args, 'path'));
    if (statSync(target.absPath).size > 1_000_000) throw new Error('文件超过 1 MB，请缩小修改范围');
    const before = readFileSync(target.absPath, 'utf8');
    const needle = requiredString(args, 'target', 1_000_000);
    if (typeof args.replacement !== 'string') throw new Error('replacement 必须是文字');
    const index = before.indexOf(needle);
    if (index < 0) throw new Error('未在文件中找到匹配的目标文本');
    if (before.indexOf(needle, index + 1) >= 0) throw new Error('目标文本有多处匹配，请提供更多上下文');
    writeFileSync(target.absPath, before.replace(needle, () => args.replacement as string), 'utf8');
    return { output: `已修改 ${target.relPath}`, path: target.relPath, action: 'edit' };
  });
  add('workspace', 'run_command', '在工作区根目录执行构建、测试、检查命令；此工具可修改本机文件', { command: string }, ['command'], async args => ({ output: await runAgentShell(requiredString(args, 'command', 8000), ctx.cwd, ctx.signal), action: 'cmd' }));
  const search = { path, pattern: { type: 'string', description: 'glob 文件模式，例如 **/*.ts' }, limit: { type: 'integer', minimum: 1, maximum: 200 } };
  add('search', 'glob', '按 glob 模式查找项目文件，跳过依赖、构建产物、凭据和符号链接', search, [], args => searchWorkspace(ctx, args, false));
  add('search', 'grep', '在项目文本文件中查找字面文字并返回路径和行号', { ...search, query: string, caseSensitive: { type: 'boolean' } }, ['query'], args => searchWorkspace(ctx, args, true));
  add('web', 'fetch_url', '读取公开 HTTPS 网页、JSON、RSS 或文本；返回真实来源地址和正文，不执行网页脚本', { url: string }, ['url'], async args => ({ output: await fetchPublicPage(requiredString(args, 'url', 2048), ctx.signal) }));
  add('documents', 'read_document', '提取项目内 Word、PDF、Markdown、TXT、JSON、CSV 文档内容；500 KB、PDF 100 页上限，扫描 PDF 需另做 OCR', { path }, ['path'], async args => {
    const target = pathFor(ctx, requiredString(args, 'path'));
    if (!statSync(target.absPath).isFile() || statSync(target.absPath).size > 500_000) throw new Error('文档不存在或超过 500 KB');
    const doc = await parseInputDocument({ name: basename(target.absPath), base64: readFileSync(target.absPath).toString('base64') }, ctx.searchRoots ?? [ctx.cwd, join(ctx.cwd, 'desktop')]);
    return { path: target.relPath, output: boundedOutput(`${doc.name}（${doc.characters} 字）\n${doc.content}`) };
  });
  add('git', 'git_status', '只读查看当前项目的 Git 分支、暂存和未跟踪文件状态', {}, [], async () => ({ output: boundedOutput(await execGit(ctx.cwd, ['status', '--short', '--branch', '--', '.'], ctx.signal)) }));
  add('git', 'git_diff', '只读查看当前项目的 Git 改动，支持指定文件与暂存区；排除敏感文件', { path, staged: { type: 'boolean' } }, [], async args => {
    const flags = args.staged === true ? ['--cached'] : [];
    const names = (await execGit(ctx.cwd, ['diff', ...flags, '--relative', '--no-renames', '--name-only', '-z', '--', '.'], ctx.signal)).split('\0').filter(Boolean);
    const requested = typeof args.path === 'string' ? pathFor(ctx, args.path).relPath : null;
    const safe = names.filter(name => { try { pathFor(ctx, name); return !requested || name === requested || name.startsWith(requested + '/'); } catch { return false; } });
    if (!safe.length) return { output: '指定范围没有可显示的 Git 改动（敏感文件已排除）' };
    return { output: boundedOutput(await execGit(ctx.cwd, ['diff', ...flags, '--relative', '--no-ext-diff', '--no-textconv', '--no-renames', '--', ...safe.slice(0, 60)], ctx.signal) + (safe.length > 60 ? '\n[文件超过 60 个，请指定 path]' : '')) };
  });
  add('verification', 'run_tests', '运行项目 package.json 中已有的 test、typecheck、check 或 lint 脚本，返回真实退出码；可以指定子目录', { path, script: { type: 'string', description: '默认为 test，例如 test:workbench 或 typecheck' } }, [], async args => {
    const target = pathFor(ctx, args.path ?? '.');
    const script = typeof args.script === 'string' ? args.script : 'test';
    if (!/^(?:test|typecheck|check|lint)(?::[a-z\d_.:-]+)?$/iu.test(script)) throw new Error('只允许 test、typecheck、check、lint 及其子脚本');
    const pkg = JSON.parse(readFileSync(join(target.absPath, 'package.json'), 'utf8')) as { scripts?: Record<string, unknown>; packageManager?: string };
    if (typeof pkg.scripts?.[script] !== 'string') throw new Error(`package.json 中未定义 ${script} 脚本`);
    const manager = pkg.packageManager?.startsWith('pnpm@') || existsSync(join(target.absPath, 'pnpm-lock.yaml')) || existsSync(join(ctx.cwd, 'pnpm-lock.yaml')) ? 'pnpm' : 'npm';
    const command = process.platform === 'win32' ? `${manager}.cmd run ${script}; exit $LASTEXITCODE` : `${manager} run ${script}`;
    return { action: 'cmd', output: await runAgentShell(command, target.absPath, ctx.signal) };
  });
  if (ctx.brain) add('knowledge', 'search_knowledge', '从 Jws 知识大脑检索全局、当前领域和当前项目的资料并附来源；不跨项目检索', { query: string }, ['query'], async args => {
    const result = await ctx.brain!.recall({ query: requiredString(args, 'query', 1000), projectId: ctx.projectId, domainId: ctx.domainId, crossProjects: [], graphHops: 1, tokenBudget: 3000 });
    return { output: boundedOutput(JSON.stringify({ context: result.contextText, citations: [...result.global, ...result.domain, ...result.project].map(hit => ({ title: hit.entry.title, snippet: hit.snippet, citation: hit.citation })), retrieval: result.retrieval })) };
  });
  if (ctx.askUser) add('interaction', 'ask_user', '向用户提出必须澄清的问题，并暂停工具执行等待真实回答。可给单选、多选或只用自由文字；不能替用户选择', {
    question: string,
    options: { type: 'array', maxItems: 6, items: { type: 'object', properties: { label: string, description: string }, required: ['label'], additionalProperties: false } },
    multiple: { type: 'boolean' },
  }, ['question'], async args => ({ output: JSON.stringify(await ctx.askUser!(args)) }));
  if (ctx.updatePlan) add('planning', 'update_plan', '创建或更新当前会话的执行计划，最多 12 步，同时只能有一步进行中；只记录真实进度', {
    explanation: string,
    steps: { type: 'array', minItems: 1, maxItems: 12, items: { type: 'object', properties: { step: string, status: { type: 'string', enum: ['pending', 'in_progress', 'completed'] } }, required: ['step', 'status'], additionalProperties: false } },
  }, ['steps'], args => ({ output: JSON.stringify(ctx.updatePlan!(args)) }));
  if (ctx.projectsRoot && !(ctx.delegationDepth && ctx.delegationDepth >= 1)) {
    const root = ctx.projectsRoot;
    add('local_agents', 'list_local_agents', '列出本地项目根目录（如 D:\\app）下所有可唤醒的专职本地项目 Agent（如 resume），返回其工作目录、身份简介、专属技能与脚本入口', {
      includeAll: { type: 'boolean', description: '是否列出全部一级目录；默认 false 仅列包含 AGENTS.md 或专属技能的项目' },
    }, [], args => ({
      output: boundedOutput(JSON.stringify({ projectsRoot: root, agents: discoverLocalProjectAgents(root, { includeAll: args.includeAll === true }) }, null, 2)),
    }));
    add('local_agents', 'inspect_local_agent', '读取指定本地项目（如 resume）的 AGENTS.md 工作约定、专属 Skill 规范与脚本入口', {
      target: { type: 'string', description: '本地项目目录名，例如 resume' },
    }, ['target'], args => ({
      output: boundedOutput(JSON.stringify(inspectLocalProjectAgent(root, requiredString(args, 'target', 120)), null, 2)),
    }));
    add('local_agents', 'run_local_agent_command', '在指定本地项目目录（如 resume）内安全执行其命令行/体检/出稿/评分脚本并返回真实输出', {
      target: { type: 'string', description: '本地项目目录名，例如 resume' },
      command: { type: 'string', description: '要在目标项目目录内执行的命令' },
      timeoutMs: { type: 'number', description: '超时时间（毫秒），默认 120000' },
    }, ['target', 'command'], async args => {
      const target = requiredString(args, 'target', 120);
      const command = requiredString(args, 'command', 2000);
      const rawTimeout = typeof args.timeoutMs === 'number' && Number.isFinite(args.timeoutMs) ? args.timeoutMs : 120_000;
      const timeoutMs = Math.max(5_000, Math.min(300_000, Math.floor(rawTimeout)));
      return { action: 'cmd', output: await runLocalProjectCommand(root, target, command, { signal: ctx.signal, timeoutMs }) };
    });
    if (ctx.invokeLocalAgent) {
      add('local_agents', 'invoke_local_agent', '按目标项目的 AGENTS.md 与专属 Skill 规范唤醒该本地项目 Agent（如 resume）在隔离目录内完成任务并返回结果', {
        target: { type: 'string', description: '本地项目目录名，例如 resume' },
        task: { type: 'string', description: '交给该本地项目 Agent 的具体任务说明' },
        readOnly: { type: 'boolean', description: '是否启用只读模式（仅分析核查不改文件），默认 false' },
      }, ['target', 'task'], async args => ({
        output: boundedOutput(await ctx.invokeLocalAgent!({
          target: requiredString(args, 'target', 120),
          task: requiredString(args, 'task', 4000),
          readOnly: args.readOnly === true,
        })),
      }));
    }
  }
  return tools;
}

export function createBuiltinAgentRegistry(ctx: AgentToolContext): AgentToolRegistry {
  const tools = builtinAgentTools(ctx);
  return {
    definitions: () => tools.map(tool => tool.definition),
    async execute(name, json) {
      ctx.signal?.throwIfAborted();
      const tool = tools.find(tool => tool.definition.function.name === name);
      if (!tool) throw new Error(`未知或当前不可用的工具：${name}`);
      return await tool.execute(parseToolArguments(json));
    },
  };
}
