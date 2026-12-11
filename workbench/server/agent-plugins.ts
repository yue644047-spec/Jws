import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, posix } from 'node:path';
import type { PluginBlueprint, PluginMarketSnapshot, PluginPackage, PluginSnapshot, PluginStatus, PluginTemplate } from '../shared/plugins.ts';
import { PLUGIN_PACKAGE_FORMAT } from '../shared/plugins.ts';
import { MARKET_CATEGORIES, MARKET_PRESETS } from './plugin-market.ts';
import type { DshToolHost } from './dsh-plugins.ts';
import { builtinAgentTools, parseToolArguments, type AgentToolContext, type AgentToolDefinition, type AgentToolRegistry } from './agent-tools.ts';
import { resolveOnPath } from './executables.ts';
import type { StudioConfig } from './config.ts';
import type { BrainLike } from './brain-client.ts';

export class AgentPluginError extends Error {
  readonly status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}
const BUILTINS = [
  { id: 'interaction', name: '交互问答', description: '主动提问、单选、多选与自由回答；等待你提交后继续执行。', tools: ['ask_user'] },
  { id: 'planning', name: '任务计划', description: '在会话里显示执行步骤与真实进度。', tools: ['update_plan'] },
  { id: 'workspace', name: '工作区文件与命令', description: '读取、写入和精确修改项目文件，运行本机命令。', tools: ['list_dir', 'read_file', 'write_file', 'edit_file', 'run_command'] },
  { id: 'search', name: '项目搜索', description: '按文件模式和正文查找资料，返回路径与行号。', tools: ['glob', 'grep'] },
  { id: 'web', name: '网页读取', description: '读取公开 HTTPS 网页、JSON、RSS 与文本；不执行网页脚本。', tools: ['fetch_url'] },
  { id: 'documents', name: '文档解析', description: '复用现有 Word、PDF、Markdown、TXT、JSON、CSV 解析器。', tools: ['read_document'] },
  { id: 'git', name: 'Git 检查', description: '只读查看分支、改动与暂存区；不会提交或推送。', tools: ['git_status', 'git_diff'] },
  { id: 'verification', name: '项目验证', description: '运行项目已有测试、类型检查或 lint 脚本，返回退出码。', tools: ['run_tests'] },
  { id: 'knowledge', name: '知识检索', description: '通过同一份知识大脑服务检索当前项目、领域和全局资料。', tools: ['search_knowledge'] },
  { id: 'factory', name: '插件工厂', description: '按模板生成可立即调用的插件，保存预设并统一管理。', tools: ['create_plugin'] },
  { id: 'local_agents', name: '本地项目 Agent（MCP）', description: '发现并唤醒本地项目目录（如 D:\\app\\resume）中的专职 Agent，自动加载其 AGENTS.md 与专属技能并在目标目录隔离运行。', tools: ['list_local_agents', 'inspect_local_agent', 'run_local_agent_command', 'invoke_local_agent'] },
  { id: 'dsh', name: 'DSH 插件', description: '调用 DeepSeek Harness 插件运行时中已安装的第三方工具。', tools: [] },
];
const TEMPLATES: PluginSnapshot['templates'] = [
  { id: 'workspace_search', name: '项目资料搜索', description: '固定资料目录与文件模式，输入关键词即可检索。' },
  { id: 'web_reader', name: '网页资料读取', description: '输入公开 HTTPS 地址，返回正文和来源。' },
  { id: 'document_reader', name: '项目文档读取', description: '输入文档路径，提取 Word、PDF 或文本。' },
  { id: 'project_check', name: '项目检查流程', description: '固定项目子目录和检查脚本，一次调用执行验证。' },
  { id: 'knowledge_search', name: '项目知识查询', description: '输入问题，在当前项目可用的知识范围内检索。' },
];
const TEMPLATE_TOOL: Record<PluginTemplate, string> = {
  workspace_search: 'grep', web_reader: 'fetch_url', document_reader: 'read_document', project_check: 'run_tests', knowledge_search: 'search_knowledge',
};
interface PluginState { version: 1; disabled: string[]; custom: PluginBlueprint[] }
function text(raw: unknown, label: string, max: number): string {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > max || /[\u0000-\u001f]/u.test(raw)) throw new AgentPluginError(400, `${label}需为 1～${max} 字的单行文字`);
  return raw.trim();
}
function relativePath(raw: unknown): string | undefined {
  if (raw === undefined || raw === '') return undefined;
  if (typeof raw !== 'string' || raw.length > 300 || isAbsolute(raw) || /[:\u0000-\u001f]/u.test(raw)) throw new AgentPluginError(400, '插件目录必须是工作区内的相对路径');
  const path = posix.normalize(raw.replaceAll('\\', '/'));
  if (path === '..' || path.startsWith('../') || path.startsWith('/')) throw new AgentPluginError(400, '插件目录不能越过工作区');
  return path;
}
function normalizeBlueprint(input: unknown): PluginBlueprint {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new AgentPluginError(400, '插件配置必须为对象');
  const body = input as Record<string, unknown>;
  const id = text(body.id, '插件标识', 40);
  if (!/^[a-z][a-z\d_]{2,39}$/u.test(id) || BUILTINS.some(p => p.id === id)) throw new AgentPluginError(400, '插件标识需为 3～40 位小写字母、数字或下划线，且不能与内置插件重名');
  if (!TEMPLATES.some(t => t.id === body.template)) throw new AgentPluginError(400, '请选择现有的插件模板');
  const template = body.template as PluginTemplate;
  const path = relativePath(body.path);
  const pattern = body.pattern === undefined || body.pattern === '' ? undefined : text(body.pattern, '文件模式', 300);
  if (pattern && (pattern.includes('..') || /^[\\/]|^[a-z]:/iu.test(pattern))) throw new AgentPluginError(400, '文件模式不能越过工作区');
  const script = body.script === undefined || body.script === '' ? undefined : text(body.script, '检查脚本', 80);
  if (script && !/^(?:test|typecheck|check|lint)(?::[a-z\d_.:-]+)?$/iu.test(script)) throw new AgentPluginError(400, '检查插件只支持 test、typecheck、check、lint 及其子脚本');
  const source = body.source === undefined || body.source === '' ? undefined : text(body.source, '插件来源', 40);
  if (source && !/^[a-z][a-z\d_]{0,39}$/u.test(source)) throw new AgentPluginError(400, '插件来源标识不合法');
  return { id, name: text(body.name, '插件名称', 60), description: text(body.description, '插件用途', 400), template,
    ...(path ? { path } : {}), ...(pattern ? { pattern } : {}), ...(script ? { script } : {}), ...(source ? { source } : {}),
    createdAt: typeof body.createdAt === 'number' && Number.isFinite(body.createdAt) ? body.createdAt : Date.now() };
}
const FACTORY_TOOL: AgentToolDefinition = {
  type: 'function', function: {
    name: 'create_plugin', description: '为用户需要重复使用的能力生成插件并保存；同一会话下一步即可调用 plugin_<id>。只能组合列出的真实模板，不代表安装任意第三方代码。普通一次性任务直接用现有工具。',
    parameters: { type: 'object', properties: {
      id: { type: 'string', description: '3～40 位小写字母、数字、下划线，以字母开头' },
      name: { type: 'string' }, description: { type: 'string' },
      template: { type: 'string', enum: TEMPLATES.map(t => t.id) },
      path: { type: 'string', description: '搜索或验证插件的固定相对目录，默认工作区根目录' },
      pattern: { type: 'string', description: '搜索插件的固定 glob 模式，例如 **/*.md' },
      script: { type: 'string', description: '验证插件调用的已有脚本，例如 test:workbench' },
    }, required: ['id', 'name', 'description', 'template'], additionalProperties: false },
  },
};

export class AgentPluginFactory {
  private readonly file: string;
  private readonly config: StudioConfig;
  private readonly brain: () => BrainLike | null;
  private readonly dsh: DshToolHost | null;
  private state: PluginState | null = null;
  constructor(config: StudioConfig, brain: () => BrainLike | null, dsh: DshToolHost | null = null) {
    this.config = config;
    this.brain = brain;
    this.dsh = dsh;
    this.file = join(config.studioDataDir, 'plugins.json');
  }
  private load(): PluginState {
    if (this.state) return this.state;
    if (!existsSync(this.file)) return this.state = { version: 1, disabled: [], custom: [] };
    try {
      const raw = JSON.parse(readFileSync(this.file, 'utf8')) as PluginState;
      if (!raw || raw.version !== 1 || !Array.isArray(raw.disabled) || raw.disabled.some(id => typeof id !== 'string') || !Array.isArray(raw.custom) || raw.custom.length > 40) throw new Error('schema');
      const custom = raw.custom.map(normalizeBlueprint);
      if (new Set(custom.map(p => p.id)).size !== custom.length) throw new Error('duplicate');
      return this.state = { version: 1, disabled: [...new Set(raw.disabled)], custom };
    } catch { throw new AgentPluginError(500, '插件配置无法读取，原文件已保留；请检查 studio/plugins.json 后重试'); }
  }
  private save(next: PluginState): void {
    const temp = `${this.file}.${randomUUID()}.tmp`;
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      writeFileSync(temp, JSON.stringify(next, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
      renameSync(temp, this.file);
      this.state = next;
    } catch {
      try { unlinkSync(temp); } catch { /* Preserve the original configuration. */ }
      throw new AgentPluginError(500, '插件配置保存失败，请检查数据目录是否可写');
    }
  }
  private enabled(id: string): boolean { return !this.load().disabled.includes(id); }
  snapshot(): PluginSnapshot {
    const state = this.load();
    const dshSnapshot = this.dsh?.toolSnapshot() ?? null;
    const plugins: PluginStatus[] = BUILTINS.map(plugin => {
      const reason = plugin.id === 'knowledge' && !this.brain() ? '知识大脑当前不可用，恢复共享服务后可用'
        : plugin.id === 'git' && !resolveOnPath('git') ? '本机未找到 Git'
        : plugin.id === 'dsh' ? (!dshSnapshot ? 'DSH 插件运行时尚未配置' : !dshSnapshot.available ? dshSnapshot.reason : null)
        : null;
      const tools = plugin.id === 'dsh' ? (dshSnapshot?.tools.map(tool => `dsh_${tool.name}`) ?? []) : [...plugin.tools];
      return { ...plugin, tools, builtIn: true, enabled: this.enabled(plugin.id), available: !reason, reason, source: null };
    });
    for (const custom of state.custom) {
      const dependency = plugins.find(p => p.tools.includes(TEMPLATE_TOOL[custom.template]))!;
      const reason = !dependency.enabled ? `依赖的「${dependency.name}」已停用` : dependency.reason;
      plugins.push({ id: custom.id, name: custom.name, description: custom.description, builtIn: false, tools: [`plugin_${custom.id}`], enabled: this.enabled(custom.id), available: !reason, reason, source: custom.source ?? null });
    }
    return { plugins, templates: TEMPLATES.map(t => ({ ...t })) };
  }
  marketplace(): PluginMarketSnapshot {
    const installed = new Map<string, string>();
    for (const plugin of this.load().custom) if (plugin.source) installed.set(plugin.source, plugin.id);
    return {
      items: MARKET_PRESETS.map(preset => ({ ...preset, tags: [...preset.tags], installedId: installed.get(preset.id) ?? null })),
      categories: MARKET_CATEGORIES.map(category => ({ ...category })),
    };
  }
  installMarket(presetId: string): PluginSnapshot {
    const preset = MARKET_PRESETS.find(item => item.id === presetId);
    if (!preset) throw new AgentPluginError(404, '市场中不存在该插件');
    const state = this.load();
    if (state.custom.some(item => item.source === preset.id)) throw new AgentPluginError(409, '该市场插件已安装，可在插件列表中管理');
    const id = `market_${preset.id}`;
    if (state.custom.some(item => item.id === id)) throw new AgentPluginError(409, `插件标识 ${id} 已被其他插件占用，请先删除或改名后再安装`);
    return this.create({ id, name: preset.name, description: preset.description, template: preset.template,
      ...(preset.path ? { path: preset.path } : {}), ...(preset.pattern ? { pattern: preset.pattern } : {}), ...(preset.script ? { script: preset.script } : {}),
      source: preset.id });
  }
  exportPackage(id: string): PluginPackage {
    const plugin = this.load().custom.find(item => item.id === id);
    if (!plugin) throw new AgentPluginError(404, '只能导出已保存的自建插件');
    return { format: PLUGIN_PACKAGE_FORMAT, version: 1, exportedAt: Date.now(), plugin: { ...plugin } };
  }
  importPackage(input: unknown): PluginSnapshot {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new AgentPluginError(400, '插件包必须为对象');
    const body = input as Record<string, unknown>;
    if (body.format !== PLUGIN_PACKAGE_FORMAT || body.version !== 1) throw new AgentPluginError(400, '不是可识别的 Jws 插件包（format=jws-plugin, version=1）');
    const blueprint = normalizeBlueprint(body.plugin);
    // 市场来源只在本机安装时记录；导入包按自建插件处理，避免跨设备错误关联。
    const config = { ...blueprint };
    delete config.source;
    return this.create(config);
  }
  setEnabled(id: string, enabled: unknown): PluginSnapshot {
    const state = this.load();
    if (!BUILTINS.some(p => p.id === id) && !state.custom.some(p => p.id === id)) throw new AgentPluginError(404, '插件不存在');
    if (typeof enabled !== 'boolean') throw new AgentPluginError(400, 'enabled 必须为布尔值');
    this.save({ ...state, disabled: enabled ? state.disabled.filter(item => item !== id) : [...new Set([...state.disabled, id])] });
    return this.snapshot();
  }
  create(input: unknown): PluginSnapshot {
    if (!this.enabled('factory')) throw new AgentPluginError(409, '请先启用插件工厂');
    const state = this.load();
    const blueprint = normalizeBlueprint(input);
    if (state.custom.some(p => p.id === blueprint.id)) throw new AgentPluginError(409, '插件标识已存在，请使用其他标识');
    if (state.custom.length >= 40) throw new AgentPluginError(409, '最多保存 40 个自建插件，请先删除不再使用的插件');
    this.save({ ...state, custom: [...state.custom, blueprint] });
    return this.snapshot();
  }
  remove(id: string): PluginSnapshot {
    const state = this.load();
    if (BUILTINS.some(p => p.id === id)) throw new AgentPluginError(400, '内置插件可停用，不能删除');
    if (!state.custom.some(p => p.id === id)) throw new AgentPluginError(404, '插件不存在');
    this.save({ ...state, custom: state.custom.filter(p => p.id !== id), disabled: state.disabled.filter(item => item !== id) });
    return this.snapshot();
  }
  registry(context: AgentToolContext): AgentToolRegistry {
    const core = builtinAgentTools({
      ...context,
      projectsRoot: context.projectsRoot ?? this.config.projectsRoot,
      brain: this.brain(),
      searchRoots: [this.config.jwsRoot, join(this.config.jwsRoot, 'desktop'), context.cwd],
    });
    const usable = () => core.filter(tool => this.enabled(tool.plugin));
    const customTools = () => this.load().custom.filter(plugin => this.enabled(plugin.id) && usable().some(t => t.definition.function.name === TEMPLATE_TOOL[plugin.template]));
    const dshToolsNow = () => {
      if (!this.enabled('dsh')) return null;
      const snapshot = this.dsh?.toolSnapshot() ?? null;
      return snapshot?.available ? snapshot.tools : null;
    };
    return {
      definitions: () => {
        const dshTools = dshToolsNow() ?? [];
        return [
          ...usable().map(tool => tool.definition),
          ...(this.enabled('factory') ? [FACTORY_TOOL] : []),
          ...customTools().map(plugin => ({ type: 'function' as const, function: {
            name: `plugin_${plugin.id}`, description: `${plugin.name}：${plugin.description}`,
            parameters: { type: 'object', properties: { input: { type: 'string', description: plugin.template === 'web_reader' ? '公开 HTTPS 网址' : plugin.template === 'document_reader' ? '工作区内文档相对路径' : '搜索关键词' } }, required: plugin.template === 'project_check' ? [] : ['input'], additionalProperties: false },
          } })),
          ...dshTools
            .filter(tool => !usable().some(core => core.definition.function.name === `dsh_${tool.name}`))
            .map(tool => ({ type: 'function' as const, function: {
              name: `dsh_${tool.name}`, description: `[DSH 插件] ${tool.description}`,
              parameters: tool.parameters,
            } })),
        ];
      },
      execute: async (name, json) => {
        context.signal?.throwIfAborted();
        const args = parseToolArguments(json);
        if (name === 'create_plugin' && this.enabled('factory')) {
          this.create(args);
          return { output: `插件已创建并注册，可在下一步调用 plugin_${String(args.id).trim()}；插件预设已保存。` };
        }
        const dshTools = dshToolsNow();
        if (name.startsWith('dsh_') && dshTools) {
          const tool = dshTools.find(item => `dsh_${item.name}` === name);
          if (!tool || !this.dsh) throw new AgentPluginError(404, `DSH 插件工具不存在或已停用：${name}`);
          return await this.dsh.executeTool(tool.name, args);
        }
        const original = usable().find(tool => tool.definition.function.name === name);
        if (original) return await original.execute(args);
        const custom = customTools().find(plugin => `plugin_${plugin.id}` === name);
        if (!custom) throw new AgentPluginError(404, `工具不存在、已停用或当前不可用：${name}`);
        const tool = usable().find(tool => tool.definition.function.name === TEMPLATE_TOOL[custom.template])!;
        const mapped = custom.template === 'workspace_search' ? { query: args.input, path: custom.path ?? '.', pattern: custom.pattern ?? '**/*' }
          : custom.template === 'web_reader' ? { url: args.input }
          : custom.template === 'document_reader' ? { path: args.input }
          : custom.template === 'project_check' ? { path: custom.path ?? '.', script: custom.script ?? 'test' }
          : { query: args.input };
        return await tool.execute(mapped);
      },
    };
  }
}
