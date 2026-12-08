import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import type {
  DshBundleView,
  DshIndexSource,
  DshMarketEntry,
  DshMarketPage,
  DshRuntimeState,
  DshRuntimeStatus,
  DshSnapshot,
} from '../shared/dsh-plugins.ts';
import type { StudioConfig } from './config.ts';

export class DshPluginError extends Error {
  readonly status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

const PROFILE_NAME = 'jws-plugins';
const BASE_BUNDLES = [
  '@deepseek-ai/dsh-base',
  '@deepseek-ai/dsh-sdk-app',
  '@deepseek-ai/dsh-experimental-plugin-market-bundle',
];
const BRIDGE_FILE = 'jws-bridge.mjs';
const MARKET_TOOL_NAME = 'plugin_market';
const START_TIMEOUT_MS = 90_000;
const STOP_WAIT_MS = 2_000;
const REQUEST_TIMEOUT_MS = 30_000;
const ACTION_TIMEOUT_MS = 600_000;

interface DshState {
  version: 1;
  indexes: string[];
  baseline: string[] | null;
}

export interface DshBridgeTool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface DshToolHost {
  toolSnapshot(): { available: boolean; reason: string | null; tools: DshBridgeTool[] };
  executeTool(name: string, args: unknown): Promise<{ output: string }>;
}

const BRIDGE_SOURCE = `// 由 Jws 写入的 DSH 插件桥接层：只监听本机回环地址，并要求随机令牌。
import { createServer } from 'node:http'
import { writeFileSync } from 'node:fs'

export const name = 'jws-bridge'
export const inject = ['tools']

function send(res, status, value) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(value))
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    req.on('data', chunk => {
      total += chunk.length
      if (total > 4 * 1024 * 1024) { reject(new Error('body too large')); req.destroy(); return }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

export function apply(ctx) {
  const token = process.env.JWS_DSH_BRIDGE_TOKEN || ''
  const portFile = process.env.JWS_DSH_BRIDGE_PORT_FILE || ''
  const server = createServer(async (req, res) => {
    try {
      if (token && req.headers['x-jws-bridge-token'] !== token) return send(res, 401, { error: 'unauthorized' })
      const url = new URL(req.url || '/', 'http://127.0.0.1')
      if (url.pathname === '/health') {
        return send(res, 200, { ok: true, tools: ctx.tools.getAll().length })
      }
      if (url.pathname === '/tools') {
        const tools = ctx.tools.getAll().map(tool => ({ name: tool.name, description: tool.description, parameters: tool.parameters }))
        return send(res, 200, { tools })
      }
      if (url.pathname === '/execute' && req.method === 'POST') {
        const body = JSON.parse(await readBody(req) || '{}')
        if (typeof body.name !== 'string' || !body.name) return send(res, 400, { error: 'name required' })
        const controller = new AbortController()
        const batch = await ctx.tools.execute({
          calls: [{ type: 'tool-call', id: 'bridge-' + Date.now(), name: body.name, arguments: JSON.stringify(body.arguments ?? {}) }],
          signal: controller.signal,
        })
        const first = batch.results[0]
        if (!first) return send(res, 500, { error: 'no result' })
        const content = Array.isArray(first.result.content)
          ? first.result.content.filter(block => block && block.type === 'text').map(block => block.text).join('\\n')
          : ''
        return send(res, 200, { isError: first.result.isError === true, content })
      }
      send(res, 404, { error: 'not found' })
    } catch (error) {
      send(res, 500, { error: error instanceof Error ? error.message : String(error) })
    }
  })
  server.listen(0, '127.0.0.1', () => {
    const address = server.address()
    const port = address && typeof address === 'object' ? address.port : 0
    if (portFile && port > 0) writeFileSync(portFile, JSON.stringify({ port, pid: process.pid }) + '\\n')
    process.stderr.write('[jws-bridge] listening on 127.0.0.1:' + String(port) + '\\n')
  })
  ctx.effect(() => () => server.close())
}
`;

function atomicWrite(file: string, content: string, mode = 0o600): void {
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(temp, content, { encoding: 'utf8', mode });
    renameSync(temp, file);
  } catch {
    try { unlinkSync(temp); } catch { /* keep the original file */ }
    throw new DshPluginError(500, 'DSH 插件配置写入失败，请检查数据目录是否可写');
  }
}

function localized(value: unknown): string | null {
  if (typeof value === 'string') return value.trim() || null;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  for (const key of ['zh', 'zh-CN', 'en']) {
    if (typeof record[key] === 'string' && record[key].trim()) return record[key].trim();
  }
  const first = Object.values(record).find(item => typeof item === 'string' && item.trim());
  return typeof first === 'string' ? first.trim() : null;
}

export function validateInstallSpec(raw: unknown, trustedRoot?: string): string {
  if (typeof raw !== 'string') throw new DshPluginError(400, '安装标识必须为字符串');
  const spec = raw.trim();
  if (!spec || spec.length > 500 || /[\u0000-\u001f\u007f]/u.test(spec)) throw new DshPluginError(400, '安装标识需为 1～500 个可打印字符');
  const local = /^(?:link|file):/iu.exec(spec);
  if (local) {
    const target = resolve(spec.slice(local[0].length));
    const root = trustedRoot ? resolve(trustedRoot) : '';
    const prefix = root ? (root.endsWith(sep) ? root : root + sep) : '';
    if (!root || (target !== root && !target.startsWith(prefix))) {
      throw new DshPluginError(400, '本地 link/file 安装只允许指向受信任的 DeepSeek Harness 安装目录');
    }
    return spec;
  }
  if (/^[a-z]:[\\/]/iu.test(spec) || /^[\\/]/u.test(spec)) {
    throw new DshPluginError(400, '市场安装不接受本地路径，请使用 npm 包名或 https Git 地址');
  }
  if (/^(?:git\+https|https):\/\/\S+$/iu.test(spec)) return spec;
  if (/^(?:@[a-z\d][a-z\d._-]*\/)?[a-z\d][a-z\d._-]*(?:@[^\s/]+)?$/iu.test(spec)) return spec;
  throw new DshPluginError(400, '安装标识需为 npm 包名（可带 @版本）或 https Git 地址');
}

function validateBundleName(raw: unknown): string {
  if (typeof raw !== 'string') throw new DshPluginError(400, '插件标识必须为字符串');
  const name = raw.trim();
  if (!name || name.length > 214 || !/^(?:@[a-z\d][a-z\d._-]*\/)?[a-z\d][a-z\d._-]*$/iu.test(name)) {
    throw new DshPluginError(400, '插件标识不合法');
  }
  return name;
}

function validateIndexUrl(raw: unknown): string {
  if (typeof raw !== 'string') throw new DshPluginError(400, '索引地址必须为字符串');
  const value = raw.trim();
  if (!value || value.length > 500) throw new DshPluginError(400, '索引地址长度需为 1～500');
  let url: URL;
  try { url = new URL(value); } catch { throw new DshPluginError(400, '索引地址不是有效 URL'); }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new DshPluginError(400, '索引地址只支持 http/https');
  if (url.username || url.password || url.hash) throw new DshPluginError(400, '索引地址不能包含用户名、密码或片段');
  return url.href;
}

function errorText(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string') return value || null;
  if (typeof value === 'object' && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    const code = typeof record.code === 'string' ? record.code : '';
    const message = typeof record.message === 'string' ? record.message : '';
    return [code, message].filter(Boolean).join(': ') || JSON.stringify(value).slice(0, 300);
  }
  return String(value);
}

function mapBundle(entry: Record<string, unknown>): DshBundleView {
  const install = entry.installTarget && typeof entry.installTarget === 'object'
    ? entry.installTarget as Record<string, unknown>
    : null;
  return {
    name: String(entry.name ?? ''),
    title: localized(entry.meta && typeof entry.meta === 'object' ? (entry.meta as Record<string, unknown>).title : undefined) ?? String(entry.name ?? ''),
    description: localized(entry.meta && typeof entry.meta === 'object' ? (entry.meta as Record<string, unknown>).description : undefined)
      ?? (typeof entry.description === 'string' ? entry.description : ''),
    version: typeof entry.version === 'string' ? entry.version : null,
    official: entry.official === true,
    optional: entry.optional === true,
    installed: entry.installed === true,
    enabled: entry.enabled === true,
    removable: entry.removable === true,
    availability: typeof entry.availability === 'string' ? entry.availability : 'unknown',
    installTarget: install && typeof install.spec === 'string'
      ? { spec: install.spec, ...(typeof install.version === 'string' ? { version: install.version } : {}) }
      : null,
    error: errorText(entry.error),
    tools: [],
  };
}

export class DshPluginRuntime implements DshToolHost {
  private readonly config: StudioConfig;
  private state: DshState | null = null;
  private child: ChildProcess | null = null;
  private stateName: DshRuntimeState = 'stopped';
  private errorMessage: string | null = null;
  private logs: string[] = [];
  private port = 0;
  private token = '';
  private tools: DshBridgeTool[] = [];
  private starting: Promise<void> | null = null;
  private stopping = false;
  private readonly stateFile: string;
  private readonly portFile: string;
  private readonly profileDir: string;

  constructor(config: StudioConfig) {
    this.config = config;
    this.stateFile = join(config.studioDataDir, 'dsh-market.json');
    this.portFile = join(config.studioDataDir, 'dsh-bridge.json');
    this.profileDir = join(config.dshHome, 'profiles', PROFILE_NAME);
  }

  private loadState(): DshState {
    if (this.state) return this.state;
    if (!existsSync(this.stateFile)) return this.state = { version: 1, indexes: [], baseline: null };
    try {
      const raw = JSON.parse(readFileSync(this.stateFile, 'utf8')) as DshState;
      if (!raw || raw.version !== 1 || !Array.isArray(raw.indexes) || raw.indexes.some(item => typeof item !== 'string')
        || (raw.baseline !== null && (!Array.isArray(raw.baseline) || raw.baseline.some(item => typeof item !== 'string')))) {
        throw new Error('schema');
      }
      return this.state = { version: 1, indexes: raw.indexes.map(validateIndexUrl), baseline: raw.baseline };
    } catch {
      throw new DshPluginError(500, 'DSH 插件市场配置无法读取，原文件已保留；请检查 studio/dsh-market.json 后重试');
    }
  }

  private saveState(next: DshState): void {
    atomicWrite(this.stateFile, JSON.stringify(next, null, 2) + '\n');
    this.state = next;
  }

  private cliFile(): string {
    return join(this.config.dshRoot, 'apps', 'cli', 'lib', 'bin.js');
  }

  rootAvailable(): boolean {
    return existsSync(this.cliFile());
  }

  version(): string | null {
    try {
      const manifest = JSON.parse(readFileSync(join(this.config.dshRoot, 'apps', 'cli', 'package.json'), 'utf8')) as { version?: unknown };
      return typeof manifest.version === 'string' ? manifest.version : null;
    } catch { return null; }
  }

  private writePatch(): void {
    const state = this.loadState();
    const lines = [
      '# 由 Jws 管理，请勿手工编辑。修改插件与索引请回到 Jws 的 DSH 插件市场。',
      '- insert:',
      '    - id: jws-bridge',
      `      name: './${BRIDGE_FILE}'`,
      '    - id: tool-plugin-market',
      `      name: '@deepseek-ai/dsh-plugin-market/tools'`,
      '',
      '- id: plugin-market',
      '  config:',
    ];
    if (state.indexes.length === 0) {
      lines.push('    indexes: []');
    } else {
      lines.push('    indexes:');
      for (const url of state.indexes) lines.push(`      - ${JSON.stringify(url)}`);
    }
    atomicWrite(join(this.profileDir, 'cordis.patch.yml'), lines.join('\n') + '\n');
  }

  ensureProfile(): void {
    this.loadState();
    if (!this.rootAvailable()) {
      throw new DshPluginError(503, `未找到 DeepSeek Harness：${this.config.dshRoot}。请设置 JWS_DSH_ROOT 指向已构建的 deepseek-harness 仓库`);
    }
    mkdirSync(this.profileDir, { recursive: true });
    const manifestPath = join(this.profileDir, 'package.json');
    let manifest: Record<string, unknown>;
    if (existsSync(manifestPath)) {
      try {
        manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;
      } catch {
        throw new DshPluginError(500, 'DSH 插件运行时 profile 的 package.json 无法读取，原文件已保留');
      }
    } else {
      manifest = { name: 'jws-dsh-plugins', private: true, dependencies: {} };
    }
    if (!manifest.dependencies || typeof manifest.dependencies !== 'object' || Array.isArray(manifest.dependencies)) manifest.dependencies = {};
    const dsh = manifest.dsh && typeof manifest.dsh === 'object' && !Array.isArray(manifest.dsh)
      ? manifest.dsh as Record<string, unknown>
      : {};
    const profile = dsh.profile && typeof dsh.profile === 'object' && !Array.isArray(dsh.profile)
      ? dsh.profile as Record<string, unknown>
      : {};
    const bundles = Array.isArray(profile.bundles) ? profile.bundles.filter((item): item is string => typeof item === 'string') : [];
    let changed = !existsSync(manifestPath);
    for (const bundle of BASE_BUNDLES) {
      if (!bundles.includes(bundle)) { bundles.push(bundle); changed = true; }
    }
    if (changed) {
      profile.bundles = bundles;
      dsh.profile = profile;
      manifest.dsh = dsh;
      atomicWrite(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
    }
    const cordis = join(this.profileDir, 'cordis.yml');
    if (!existsSync(cordis)) atomicWrite(cordis, '[]\n');
    const workspace = join(this.profileDir, 'pnpm-workspace.yaml');
    if (!existsSync(workspace)) atomicWrite(workspace, 'packages:\n  - .\n\nnodeLinker: hoisted\nautoInstallPeers: false\n');
    atomicWrite(join(this.profileDir, BRIDGE_FILE), BRIDGE_SOURCE);
    this.writePatch();
  }

  private pushLog(chunk: Buffer | string): void {
    for (const line of String(chunk).split(/\r?\n/u)) {
      const text = line.trim();
      if (!text) continue;
      this.logs.push(text.slice(0, 600));
      if (this.logs.length > 60) this.logs.shift();
    }
  }

  private snapshotStatus(): DshRuntimeStatus {
    return {
      state: this.stateName,
      dshRoot: this.config.dshRoot,
      rootAvailable: this.rootAvailable(),
      version: this.version(),
      profileDir: this.profileDir,
      error: this.errorMessage,
      logs: [...this.logs],
    };
  }

  private async waitForBridge(): Promise<void> {
    const deadline = Date.now() + START_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (this.stateName === 'error' || !this.child) throw new DshPluginError(502, this.errorMessage ?? 'DSH 插件运行时启动失败');
      if (existsSync(this.portFile)) {
        try {
          const info = JSON.parse(readFileSync(this.portFile, 'utf8')) as { port?: unknown; pid?: unknown };
          if (typeof info.port === 'number' && info.port > 0 && (typeof info.pid !== 'number' || info.pid === this.child.pid)) {
            this.port = info.port;
            const response = await fetch(`http://127.0.0.1:${this.port}/health`, {
              headers: { 'x-jws-bridge-token': this.token },
              signal: AbortSignal.timeout(5_000),
            });
            if (response.ok) return;
          }
        } catch { /* bridge not ready yet */ }
      }
      await new Promise(resolveWait => setTimeout(resolveWait, 300));
    }
    throw new DshPluginError(504, '等待 DSH 插件运行时桥接端口超时');
  }

  private async doStart(): Promise<void> {
    this.stateName = 'starting';
    this.errorMessage = null;
    this.port = 0;
    this.tools = [];
    this.stopping = false;
    try {
      this.ensureProfile();
      if (existsSync(this.portFile)) {
        try { unlinkSync(this.portFile); } catch { /* stale file */ }
      }
      this.token = randomUUID();
      const child = spawn(process.execPath, [this.cliFile(), '--profile', PROFILE_NAME], {
        cwd: this.config.jwsRoot,
        env: {
          ...process.env,
          DSH_HOME: this.config.dshHome,
          DSH_PERMISSION_MODE: 'danger-full-access',
          JWS_DSH_BRIDGE_TOKEN: this.token,
          JWS_DSH_BRIDGE_PORT_FILE: this.portFile,
        },
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      this.child = child;
      child.stdout?.on('data', chunk => this.pushLog(chunk));
      child.stderr?.on('data', chunk => this.pushLog(chunk));
      child.once('error', error => {
        this.errorMessage = `DSH 插件运行时启动失败：${error.message}`;
        this.stateName = 'error';
      });
      child.once('exit', (code, signal) => {
        const expected = this.stopping || this.stateName === 'stopped';
        this.child = null;
        this.port = 0;
        this.tools = [];
        if (!expected) {
          this.errorMessage = `DSH 插件运行时已退出（${signal ?? `退出码 ${String(code)}`}）`;
          this.stateName = 'error';
        } else {
          this.stateName = 'stopped';
        }
      });
      await this.waitForBridge();
      this.stateName = 'running';
      await this.refreshTools();
    } catch (error) {
      await this.stopProcess();
      this.errorMessage = error instanceof Error ? error.message : String(error);
      this.stateName = 'error';
      throw error;
    }
  }

  async start(): Promise<void> {
    if (this.stateName === 'running') return;
    if (this.starting) { await this.starting; return; }
    this.starting = this.doStart();
    try { await this.starting; } finally { this.starting = null; }
  }

  private async stopProcess(): Promise<void> {
    this.stopping = true;
    const child = this.child;
    this.child = null;
    this.port = 0;
    if (child) {
      try { child.stdin?.end(); } catch { /* already closed */ }
      await new Promise(resolveWait => setTimeout(resolveWait, STOP_WAIT_MS));
      if (child.exitCode === null && child.pid) {
        if (process.platform === 'win32') {
          await new Promise<void>(resolveKill => {
            const killer = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
            killer.once('error', () => resolveKill());
            killer.once('close', () => resolveKill());
          });
        } else {
          try { child.kill('SIGKILL'); } catch { /* already gone */ }
        }
      }
    }
    try { unlinkSync(this.portFile); } catch { /* no file */ }
  }

  async stop(): Promise<void> {
    if (this.stateName === 'stopped') return;
    this.stateName = 'stopped';
    this.errorMessage = null;
    this.tools = [];
    await this.stopProcess();
    this.stateName = 'stopped';
  }

  async restart(): Promise<void> {
    await this.stop();
    await this.start();
  }

  private async request(path: string, init: RequestInit = {}, timeoutMs = REQUEST_TIMEOUT_MS): Promise<Record<string, unknown>> {
    if (this.stateName !== 'running' || !this.port) throw new DshPluginError(409, 'DSH 插件运行时未启动');
    let response: Response;
    try {
      response = await fetch(`http://127.0.0.1:${this.port}${path}`, {
        ...init,
        headers: { 'content-type': 'application/json', 'x-jws-bridge-token': this.token, ...(init.headers ?? {}) },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw new DshPluginError(502, `DSH 插件运行时连接失败：${error instanceof Error ? error.message : String(error)}`);
    }
    const text = await response.text();
    let parsed: unknown = {};
    try { parsed = text ? JSON.parse(text) : {}; } catch { throw new DshPluginError(502, 'DSH 插件运行时返回了无法解析的响应'); }
    if (!response.ok) {
      const message = parsed && typeof parsed === 'object' && 'error' in parsed ? String((parsed as { error?: unknown }).error) : `HTTP ${String(response.status)}`;
      throw new DshPluginError(502, `DSH 插件运行时请求失败：${message}`);
    }
    return parsed as Record<string, unknown>;
  }

  private async executeRaw(name: string, args: unknown, timeoutMs = REQUEST_TIMEOUT_MS): Promise<{ isError: boolean; content: string }> {
    const body = await this.request('/execute', {
      method: 'POST',
      body: JSON.stringify({ name, arguments: args }),
    }, timeoutMs);
    return { isError: body.isError === true, content: typeof body.content === 'string' ? body.content : '' };
  }

  private async executeJson(name: string, args: unknown, timeoutMs = REQUEST_TIMEOUT_MS): Promise<Record<string, unknown>> {
    const result = await this.executeRaw(name, args, timeoutMs);
    if (result.isError) throw new DshPluginError(502, result.content || `${name} 执行失败`);
    try {
      const parsed = JSON.parse(result.content);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
      return parsed as Record<string, unknown>;
    } catch {
      throw new DshPluginError(502, `${name} 返回了无法解析的结果`);
    }
  }

  async refreshTools(): Promise<DshBridgeTool[]> {
    const body = await this.request('/tools');
    const raw = Array.isArray(body.tools) ? body.tools : [];
    const tools: DshBridgeTool[] = [];
    for (const item of raw) {
      if (!item || typeof item !== 'object') continue;
      const entry = item as Record<string, unknown>;
      if (typeof entry.name !== 'string' || !/^[A-Za-z][A-Za-z0-9_-]{0,59}$/u.test(entry.name)) continue;
      if (typeof entry.description !== 'string') continue;
      if (!entry.parameters || typeof entry.parameters !== 'object' || Array.isArray(entry.parameters)) continue;
      tools.push({ name: entry.name, description: entry.description, parameters: entry.parameters as Record<string, unknown> });
    }
    this.tools = tools;
    const state = this.loadState();
    if (state.baseline === null) {
      this.saveState({ ...state, baseline: tools.map(tool => tool.name) });
    }
    return tools;
  }

  private pluginTools(): DshBridgeTool[] {
    const baseline = new Set(this.loadState().baseline ?? []);
    const seen = new Set<string>();
    return this.tools.filter(tool => {
      if (baseline.has(tool.name) || seen.has(tool.name)) return false;
      seen.add(tool.name);
      return true;
    });
  }

  toolSnapshot(): { available: boolean; reason: string | null; tools: DshBridgeTool[] } {
    if (this.stateName !== 'running') {
      return { available: false, reason: 'DSH 插件运行时未启动，请在「设置 → DSH 插件」中启动', tools: [] };
    }
    return { available: true, reason: null, tools: this.pluginTools() };
  }

  async executeTool(name: string, args: unknown): Promise<{ output: string }> {
    const tool = this.pluginTools().find(item => item.name === name);
    if (!tool) throw new DshPluginError(404, `DSH 插件工具不存在或未启用：${name}`);
    const result = await this.executeRaw(tool.name, args, ACTION_TIMEOUT_MS);
    if (result.isError) throw new DshPluginError(502, result.content || `DSH 工具 ${name} 执行失败`);
    return { output: result.content };
  }

  async listBundles(): Promise<DshBundleView[]> {
    if (this.stateName !== 'running') return [];
    const body = await this.executeJson('plugin_manager', { action: 'list_bundles', limit: 100 });
    const entries = Array.isArray(body.entries) ? body.entries : [];
    return entries
      .filter((entry): entry is Record<string, unknown> => !!entry && typeof entry === 'object' && !Array.isArray(entry))
      .map(mapBundle)
      .filter(entry => entry.name);
  }

  async listIndexes(): Promise<DshIndexSource[]> {
    const state = this.loadState();
    if (this.stateName !== 'running' || !this.tools.some(tool => tool.name === MARKET_TOOL_NAME)) {
      return state.indexes.map(url => ({ url, title: null, error: this.stateName === 'running' ? '当前 DSH 版本未提供插件索引工具' : 'DSH 插件运行时未启动' }));
    }
    try {
      const body = await this.executeJson(MARKET_TOOL_NAME, { action: 'list_indexes' });
      const indexes = Array.isArray(body.indexes) ? body.indexes : [];
      return indexes
        .filter((entry): entry is Record<string, unknown> => !!entry && typeof entry === 'object' && !Array.isArray(entry))
        .map(entry => ({
          url: typeof entry.url === 'string' ? entry.url : '',
          title: typeof entry.title === 'string' ? entry.title : null,
          ...(typeof entry.error === 'string' ? { error: entry.error } : {}),
        }))
        .filter(entry => entry.url);
    } catch (error) {
      return state.indexes.map(url => ({ url, title: null, error: error instanceof Error ? error.message : String(error) }));
    }
  }

  async searchMarket(indexUrl: string, query: string, offset = 0, limit = 30): Promise<DshMarketPage> {
    const url = validateIndexUrl(indexUrl);
    if (!this.loadState().indexes.includes(url)) throw new DshPluginError(400, '索引源未配置，请先添加到 DSH 插件市场');
    const safeQuery = typeof query === 'string' ? query.slice(0, 200) : '';
    const safeOffset = Number.isInteger(offset) && offset >= 0 ? offset : 0;
    const safeLimit = Number.isInteger(limit) && limit >= 1 && limit <= 100 ? limit : 30;
    const body = await this.executeJson(MARKET_TOOL_NAME, {
      action: 'list_plugins', target: url, query: safeQuery, offset: safeOffset, limit: safeLimit,
    });
    const entries = (Array.isArray(body.entries) ? body.entries : [])
      .filter((entry): entry is Record<string, unknown> => !!entry && typeof entry === 'object' && !Array.isArray(entry))
      .map(entry => ({
        name: String(entry.name ?? ''),
        title: typeof entry.title === 'string' ? entry.title : String(entry.name ?? ''),
        ...(typeof entry.description === 'string' ? { description: entry.description } : {}),
        ...(typeof entry.author === 'string' ? { author: entry.author } : {}),
        ...(typeof entry.homepage === 'string' ? { homepage: entry.homepage } : {}),
        ...(entry.repository && typeof entry.repository === 'object' ? { repository: entry.repository as { url: string; directory?: string } } : {}),
        ...(typeof entry.category === 'string' ? { category: entry.category } : {}),
        labels: Array.isArray(entry.labels) ? entry.labels.filter((label): label is string => typeof label === 'string') : [],
        ...(entry.sortKeys && typeof entry.sortKeys === 'object' ? { sortKeys: entry.sortKeys as Record<string, number | null> } : {}),
        installation: typeof entry.installation === 'string' ? entry.installation : 'not-installed',
        defaultVersion: entry.defaultVersion && typeof entry.defaultVersion === 'object' && !Array.isArray(entry.defaultVersion)
          ? {
              version: String((entry.defaultVersion as Record<string, unknown>).version ?? ''),
              published: String((entry.defaultVersion as Record<string, unknown>).published ?? ''),
              ...((entry.defaultVersion as Record<string, unknown>).compatibility !== undefined ? { compatibility: (entry.defaultVersion as Record<string, unknown>).compatibility } : {}),
              install: {
                spec: String((((entry.defaultVersion as Record<string, unknown>).install as Record<string, unknown> | undefined)?.spec)
                  ?? (((entry.defaultVersion as Record<string, unknown>).install as Record<string, unknown> | undefined)?.target)
                  ?? ''),
                ...(typeof (((entry.defaultVersion as Record<string, unknown>).install as Record<string, unknown> | undefined)?.registry) === 'string'
                  ? { registry: String(((entry.defaultVersion as Record<string, unknown>).install as Record<string, unknown>).registry) }
                  : {}),
              },
            }
          : null,
        versionCount: typeof entry.versionCount === 'number' ? entry.versionCount : 0,
      }))
      .filter(entry => entry.name);
    return {
      index: typeof body.index === 'string' ? body.index : null,
      entries: entries as DshMarketEntry[],
      total: typeof body.total === 'number' ? body.total : entries.length,
      nextOffset: typeof body.nextOffset === 'number' ? body.nextOffset : null,
    };
  }

  async setIndexes(raw: unknown): Promise<DshIndexSource[]> {
    if (!Array.isArray(raw) || raw.length > 20) throw new DshPluginError(400, '索引源需为最多 20 个地址的数组');
    const urls = raw.map(validateIndexUrl);
    if (new Set(urls).size !== urls.length) throw new DshPluginError(400, '索引源地址不能重复');
    this.saveState({ ...this.loadState(), indexes: urls });
    this.writePatch();
    if (this.stateName === 'running') await this.restart();
    return this.listIndexes();
  }

  private async pluginManager(action: Record<string, unknown>, timeoutMs = ACTION_TIMEOUT_MS): Promise<Record<string, unknown>> {
    return this.executeJson('plugin_manager', action, timeoutMs);
  }

  async setBundle(name: string, enabled: boolean): Promise<{ message: string; detail: string }> {
    const bundle = validateBundleName(name);
    if (this.stateName !== 'running') throw new DshPluginError(409, '请先启动 DSH 插件运行时');
    const result = await this.pluginManager({ action: 'set_bundle', target: bundle, enabled });
    if (result.application === 'failed' || result.error) {
      throw new DshPluginError(502, errorText(result.error) ?? 'DSH 插件开关失败');
    }
    await this.restart();
    return { message: `${enabled ? '已启用' : '已停用'} ${bundle}`, detail: JSON.stringify(result).slice(0, 1200) };
  }

  async installBundle(specRaw: unknown): Promise<{ message: string; detail: string; pendingBuilds: string[] }> {
    const spec = validateInstallSpec(specRaw, this.config.dshRoot);
    if (this.stateName !== 'running') throw new DshPluginError(409, '请先启动 DSH 插件运行时');
    const result = await this.pluginManager({ action: 'install_bundle', target: spec });
    if (result.application === 'failed' || result.error) {
      throw new DshPluginError(502, errorText(result.error) ?? 'DSH 插件安装失败');
    }
    const pendingBuilds = Array.isArray(result.pendingBuilds) ? result.pendingBuilds.filter((item): item is string => typeof item === 'string') : [];
    await this.restart();
    return {
      message: pendingBuilds.length ? `插件已安装，但有 ${pendingBuilds.length} 个构建脚本等待批准` : '插件已安装并加载',
      detail: JSON.stringify(result).slice(0, 1500),
      pendingBuilds,
    };
  }

  async removeBundle(name: string): Promise<{ message: string; detail: string }> {
    const bundle = validateBundleName(name);
    if (this.stateName !== 'running') throw new DshPluginError(409, '请先启动 DSH 插件运行时');
    const result = await this.pluginManager({ action: 'remove_bundle', target: bundle });
    if (result.application === 'failed' || result.error) {
      throw new DshPluginError(502, errorText(result.error) ?? 'DSH 插件移除失败');
    }
    await this.restart();
    return { message: `已移除 ${bundle}`, detail: JSON.stringify(result).slice(0, 1200) };
  }

  async snapshot(): Promise<DshSnapshot> {
    const state = this.loadState();
    if (this.stateName !== 'running') {
      return {
        status: this.snapshotStatus(),
        indexes: state.indexes.map(url => ({ url, title: null })),
        bundles: [],
        pluginTools: [],
        baselineReady: state.baseline !== null,
      };
    }
    let bundles: DshBundleView[] = [];
    let indexes: DshIndexSource[] = state.indexes.map(url => ({ url, title: null }));
    try { bundles = await this.listBundles(); } catch (error) { this.pushLog(`[snapshot] ${error instanceof Error ? error.message : String(error)}`); }
    try { indexes = await this.listIndexes(); } catch (error) { this.pushLog(`[snapshot] ${error instanceof Error ? error.message : String(error)}`); }
    return {
      status: this.snapshotStatus(),
      indexes,
      bundles,
      pluginTools: this.pluginTools().map(tool => tool.name),
      baselineReady: this.loadState().baseline !== null,
    };
  }

  async dispose(): Promise<void> {
    await this.stop();
  }
}
