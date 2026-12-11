import { resolveStudioConfig, type StudioConfig } from './config.ts';
import { builtinAgentTools, type AgentToolRegistry } from './agent-tools.ts';
import { runStandaloneDeepSeekAgent } from './deepseek-agent.ts';
import { resolveDeepSeekCredentials } from './executables.ts';
import {
  buildLocalAgentSystemPrompt,
  discoverLocalProjectAgents,
  inspectLocalProjectAgent,
  runLocalProjectCommand,
} from './local-project-agents.ts';

export interface McpJsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface McpJsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export interface LocalAgentsMcpOptions {
  projectsRoot: string;
  config?: StudioConfig;
  invokeAi?: (input: { target: string; task: string; readOnly: boolean }) => Promise<string>;
}

const READONLY_PLUGINS = new Set(['search', 'documents', 'git', 'knowledge']);
const READONLY_TOOLS = new Set(['list_dir', 'read_file', 'glob', 'grep', 'read_document', 'git_status', 'git_diff']);

export function createIsolatedProjectToolRegistry(
  projectCwd: string,
  projectsRoot: string,
  readOnly: boolean,
  signal?: AbortSignal,
): AgentToolRegistry {
  const core = builtinAgentTools({
    cwd: projectCwd,
    signal,
    projectsRoot,
    delegationDepth: 1,
    searchRoots: [projectCwd],
  });
  const allowed = core.filter(tool => {
    if (tool.plugin === 'local_agents' || tool.plugin === 'interaction' || tool.plugin === 'planning') return false;
    if (readOnly) {
      return READONLY_PLUGINS.has(tool.plugin) || READONLY_TOOLS.has(tool.definition.function.name);
    }
    return true;
  });
  return {
    definitions: () => allowed.map(t => t.definition),
    execute: async (name, argsJson) => {
      const hit = allowed.find(t => t.definition.function.name === name);
      if (!hit) {
        throw new Error(readOnly ? `只读模式下禁止调用工具：${name}` : `当前隔离本地 Agent 不支持工具：${name}`);
      }
      const parsed = JSON.parse(argsJson || '{}') as Record<string, unknown>;
      return await hit.execute(parsed);
    },
  };
}

export const LOCAL_AGENTS_MCP_TOOLS = [
  {
    name: 'list_local_agents',
    description: '扫描本地项目根目录（如 D:\\app），列出所有可唤醒的本地项目 Agent（如 resume），返回目录、身份摘要、专属技能与脚本入口。',
    inputSchema: {
      type: 'object',
      properties: {
        includeAll: {
          type: 'boolean',
          description: '是否列出全部一级目录；默认 false 仅列出包含 AGENTS.md 或 .agents/skills 的专职 Agent 项目。',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'inspect_local_agent',
    description: '读取指定本地项目 Agent（如 resume）的 AGENTS.md 工作约定、专属 Skill 规范、README 摘录与快捷脚本列表。',
    inputSchema: {
      type: 'object',
      properties: {
        target: { type: 'string', description: '本地项目目录名，例如 resume' },
      },
      required: ['target'],
      additionalProperties: false,
    },
  },
  {
    name: 'run_local_agent_command',
    description: '在指定本地项目目录内安全执行命令脚本（如体检、评分、出稿、测试脚本），返回命令行真实输出。',
    inputSchema: {
      type: 'object',
      properties: {
        target: { type: 'string', description: '本地项目目录名，例如 resume' },
        command: { type: 'string', description: '要在目标项目目录执行的命令，例如 python score\\resume_score.py' },
        timeoutMs: { type: 'number', description: '超时时间（毫秒），默认 120000，最大 300000' },
      },
      required: ['target', 'command'],
      additionalProperties: false,
    },
  },
  {
    name: 'invoke_local_agent',
    description: '按目标项目的 AGENTS.md 与专属 Skill 规范唤醒该本地项目 Agent 独立完成任务（工具权限严格隔离在目标目录内），返回执行结论。',
    inputSchema: {
      type: 'object',
      properties: {
        target: { type: 'string', description: '本地项目目录名，例如 resume' },
        task: { type: 'string', description: '交给该本地项目 Agent 的具体任务说明' },
        readOnly: { type: 'boolean', description: '是否启用只读模式（仅分析/核查，不改写目标项目文件），默认 false' },
      },
      required: ['target', 'task'],
      additionalProperties: false,
    },
  },
] as const;

export async function handleLocalAgentsMcpRequest(
  req: McpJsonRpcRequest,
  options: LocalAgentsMcpOptions,
): Promise<McpJsonRpcResponse | null> {
  const id = req.id ?? null;

  if (req.method === 'notifications/initialized' || req.method.startsWith('notifications/')) {
    return null;
  }

  if (req.method === 'initialize') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'jws-local-agents', version: '1.0.0' },
      },
    };
  }

  if (req.method === 'ping') {
    return { jsonrpc: '2.0', id, result: {} };
  }

  if (req.method === 'tools/list') {
    return {
      jsonrpc: '2.0',
      id,
      result: { tools: LOCAL_AGENTS_MCP_TOOLS },
    };
  }

  if (req.method === 'tools/call') {
    const params = req.params ?? {};
    const toolName = typeof params.name === 'string' ? params.name : '';
    const args = (params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
      ? params.arguments
      : {}) as Record<string, unknown>;

    try {
      let text = '';
      if (toolName === 'list_local_agents') {
        const list = discoverLocalProjectAgents(options.projectsRoot, {
          includeAll: args.includeAll === true,
        });
        text = JSON.stringify({ projectsRoot: options.projectsRoot, count: list.length, agents: list }, null, 2);
      } else if (toolName === 'inspect_local_agent') {
        const target = typeof args.target === 'string' ? args.target : '';
        const detail = inspectLocalProjectAgent(options.projectsRoot, target);
        text = JSON.stringify(detail, null, 2);
      } else if (toolName === 'run_local_agent_command') {
        const target = typeof args.target === 'string' ? args.target : '';
        const command = typeof args.command === 'string' ? args.command : '';
        const rawTimeout = typeof args.timeoutMs === 'number' && Number.isFinite(args.timeoutMs) ? args.timeoutMs : 120_000;
        const timeoutMs = Math.max(5_000, Math.min(300_000, Math.floor(rawTimeout)));
        text = await runLocalProjectCommand(options.projectsRoot, target, command, { timeoutMs });
      } else if (toolName === 'invoke_local_agent') {
        const target = typeof args.target === 'string' ? args.target : '';
        const task = typeof args.task === 'string' ? args.task.trim() : '';
        if (!task) throw new Error('task 不能为空');
        const readOnly = args.readOnly === true;

        if (options.invokeAi) {
          text = await options.invokeAi({ target, task, readOnly });
        } else {
          const config = options.config ?? resolveStudioConfig({ projectsRoot: options.projectsRoot });
          const creds = resolveDeepSeekCredentials(config);
          if (!creds) {
            throw new Error('未检测到可用 DeepSeek 凭据，无法运行 invoke_local_agent；可改用 inspect_local_agent 或 run_local_agent_command。');
          }
          const detail = inspectLocalProjectAgent(options.projectsRoot, target);
          const systemPrompt = buildLocalAgentSystemPrompt(detail, readOnly);
          const registry = createIsolatedProjectToolRegistry(detail.cwd, options.projectsRoot, readOnly);
          const out = await runStandaloneDeepSeekAgent({
            cwd: detail.cwd,
            prompt: task,
            systemPrompt,
            apiKey: creds.apiKey,
            baseUrl: creds.baseUrl,
            model: creds.model ?? config.defaultModel,
            timeoutMs: 180_000,
            toolRegistry: registry,
            maxSteps: 18,
          });
          text = [
            `【本地项目 Agent 执行完成：${detail.id} (${detail.cwd})】`,
            `模式：${readOnly ? '只读核查' : '受控执行'}`,
            '',
            out.finalResponse.trim() || '（执行完成，无文本回复）',
          ].join('\n');
        }
      } else {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `未知 MCP 工具：${toolName}` },
        };
      }

      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text }],
          isError: false,
        },
      };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: `执行失败：${msg}` }],
          isError: true,
        },
      };
    }
  }

  return {
    jsonrpc: '2.0',
    id,
    error: { code: -32601, message: `不支持的 MCP 方法：${req.method}` },
  };
}

export function startLocalAgentsMcpStdioServer(options?: Partial<LocalAgentsMcpOptions>): void {
  const config = options?.config ?? resolveStudioConfig({
    ...(process.env.JWS_PROJECTS_ROOT ? { projectsRoot: process.env.JWS_PROJECTS_ROOT } : {}),
  });
  const mcpOpts: LocalAgentsMcpOptions = {
    projectsRoot: options?.projectsRoot ?? config.projectsRoot,
    config,
    invokeAi: options?.invokeAi,
  };

  let buffer = Buffer.alloc(0);
  const writeMessage = (payload: McpJsonRpcResponse) => {
    const line = `${JSON.stringify(payload)}\n`;
    process.stdout.write(line);
  };

  const dispatchLine = async (rawLine: string) => {
    const trimmed = rawLine.trim();
    if (!trimmed) return;
    let parsed: McpJsonRpcRequest;
    try {
      parsed = JSON.parse(trimmed) as McpJsonRpcRequest;
    } catch {
      writeMessage({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'JSON 解析失败' } });
      return;
    }
    const resp = await handleLocalAgentsMcpRequest(parsed, mcpOpts);
    if (resp) writeMessage(resp);
  };

  process.stdin.on('data', (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length > 0) {
      const headerEnd = buffer.indexOf('\r\n\r\n');
      const startsWithHeader = buffer.slice(0, 15).toString('utf8').toLowerCase().startsWith('content-length:');
      if (startsWithHeader) {
        if (headerEnd === -1) break;
        const headerText = buffer.slice(0, headerEnd).toString('utf8');
        const match = /content-length:\s*(\d+)/iu.exec(headerText);
        if (!match) {
          buffer = buffer.slice(headerEnd + 4);
          continue;
        }
        const len = Number(match[1]);
        const total = headerEnd + 4 + len;
        if (buffer.length < total) break;
        const body = buffer.slice(headerEnd + 4, total).toString('utf8');
        buffer = buffer.slice(total);
        void dispatchLine(body);
        continue;
      }

      const nl = buffer.indexOf('\n');
      if (nl === -1) break;
      const line = buffer.slice(0, nl).toString('utf8');
      buffer = buffer.slice(nl + 1);
      void dispatchLine(line);
    }
  });
  process.stdin.resume();
}
