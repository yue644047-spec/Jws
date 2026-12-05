import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, relative, resolve, sep } from 'node:path';

export interface AgentStreamEvent {
  kind: 'delta' | 'tool_start' | 'tool_done' | 'status';
  name?: string;
  path?: string;
  action?: 'write' | 'edit' | 'cmd';
  text: string;
}

export interface DeepSeekAgentRequest {
  cwd: string;
  prompt: string;
  history?: Array<{ role: 'user' | 'assistant'; content: string }>;
  apiKey: string;
  baseUrl: string;
  model: string;
  timeoutMs: number;
  maxSteps?: number;
  disableTools?: boolean;
  systemPrompt?: string;
  signal?: AbortSignal;
  onEvent?: (event: AgentStreamEvent) => void;
}

export interface DeepSeekAgentOutput {
  finalResponse: string;
  finishReason: string | null;
  truncated?: boolean;
  stepsUsed?: number;
}

function confinePath(cwd: string, userPath: string): string {
  const root = resolve(cwd);
  const target = resolve(root, userPath || '.');
  if (target !== root && !target.startsWith(root + sep)) {
    throw new Error(`路径越界，仅允许访问工作区内部：${userPath}`);
  }
  return target;
}

function normalizeModelId(model: string): string {
  const trimmed = model.trim();
  if (trimmed === 'deepseek-flash') return 'deepseek-chat';
  return trimmed || 'deepseek-chat';
}

function runShell(
  command: string,
  cwd: string,
  signal: AbortSignal | undefined,
  timeoutMs = 120_000,
): Promise<string> {
  return new Promise((resolveRun, rejectRun) => {
    if (signal?.aborted) {
      rejectRun(new Error('任务已取消'));
      return;
    }
    const isWin = process.platform === 'win32';
    const exe = isWin ? 'powershell.exe' : 'sh';
    const args = isWin
      ? ['-NoProfile', '-NonInteractive', '-Command', command]
      : ['-lc', command];

    const child = spawn(exe, args, {
      cwd,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let settled = false;

    const finish = (err: Error | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (err) rejectRun(err);
      else resolveRun(`exitCode=0\n${stdout}${stderr ? `\n[stderr]\n${stderr}` : ''}`.slice(0, 16_000));
    };

    const kill = () => {
      if (!child.pid) return;
      if (isWin) spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      else try { process.kill(child.pid, 'SIGTERM'); } catch { /* ignore */ }
    };

    const onAbort = () => {
      kill();
      finish(new Error('任务已由用户取消'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      kill();
      finish(new Error('命令执行超时'));
    }, timeoutMs);

    child.stdout.on('data', chunk => { stdout = (stdout + String(chunk)).slice(-24_000); });
    child.stderr.on('data', chunk => { stderr = (stderr + String(chunk)).slice(-12_000); });
    child.once('error', error => finish(error));
    child.once('close', code => {
      if (code === 0) finish(null);
      else resolveRun(`exitCode=${String(code)}\n${stdout}\n${stderr}`.slice(0, 16_000));
    });
  });
}

const TOOLS = [
  {
    type: 'function',
    function: {
      name: 'list_dir',
      description: '列出工作区内指定相对目录的文件与子目录',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string', description: '相对路径，默认为 .' } },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: '读取工作区内文件的文本内容（可指定起始与结束行）',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          startLine: { type: 'number' },
          endLine: { type: 'number' },
        },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'write_file',
      description: '写入或覆盖工作区内指定文件',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          content: { type: 'string' },
        },
        required: ['path', 'content'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'edit_file',
      description: '精确替换工作区文件中一段现有文本',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          target: { type: 'string' },
          replacement: { type: 'string' },
        },
        required: ['path', 'target', 'replacement'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'run_command',
      description: '在工作区根目录执行构建、测试、检查或只读查询命令',
      parameters: {
        type: 'object',
        properties: { command: { type: 'string' } },
        required: ['command'],
      },
    },
  },
] as const;

interface ToolExecOutcome {
  output: string;
  path?: string;
  action?: 'write' | 'edit' | 'cmd';
}

function parseToolMeta(name: string, argsJson: string): { path?: string; action?: 'write' | 'edit' | 'cmd' } {
  try {
    const args = JSON.parse(argsJson || '{}') as Record<string, unknown>;
    if ((name === 'write_file' || name === 'edit_file' || name === 'read_file' || name === 'list_dir') && typeof args.path === 'string') {
      const clean = args.path.replaceAll('\\', '/').replace(/^\.\//u, '').trim();
      return {
        ...(clean ? { path: clean } : {}),
        ...(name === 'write_file' ? { action: 'write' } : name === 'edit_file' ? { action: 'edit' } : {}),
      };
    }
    if (name === 'run_command') return { action: 'cmd' };
  } catch { /* ignore partial json */ }
  return {};
}

async function executeTool(
  name: string,
  argsJson: string,
  cwd: string,
  signal: AbortSignal | undefined,
): Promise<ToolExecOutcome> {
  let args: Record<string, unknown> = {};
  try {
    args = JSON.parse(argsJson || '{}') as Record<string, unknown>;
  } catch {
    return { output: '工具参数 JSON 解析失败' };
  }

  switch (name) {
    case 'list_dir': {
      const target = confinePath(cwd, typeof args.path === 'string' ? args.path : '.');
      if (!existsSync(target)) return { output: '目录不存在' };
      const entries = readdirSync(target, { withFileTypes: true })
        .filter(e => e.name !== 'node_modules' && e.name !== '.git')
        .slice(0, 120)
        .map(e => `${e.isDirectory() ? '[dir]' : '[file]'} ${e.name}`);
      return { output: entries.join('\n') || '（空目录）' };
    }
    case 'read_file': {
      const target = confinePath(cwd, String(args.path ?? ''));
      if (!existsSync(target) || statSync(target).isDirectory()) return { output: '文件不存在或为目录' };
      const lines = readFileSync(target, 'utf8').split(/\r?\n/u);
      const start = Math.max(1, Number(args.startLine ?? 1));
      const end = Math.min(lines.length, Number(args.endLine ?? start + 240));
      return {
        path: relative(cwd, target).replaceAll('\\', '/'),
        output: lines
          .slice(start - 1, end)
          .map((l, idx) => `${start + idx}: ${l}`)
          .join('\n')
          .slice(0, 16_000),
      };
    }
    case 'write_file': {
      const target = confinePath(cwd, String(args.path ?? ''));
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, String(args.content ?? ''), 'utf8');
      const rel = relative(cwd, target).replaceAll('\\', '/') || '.';
      return { output: `已写入 ${rel}`, path: rel, action: 'write' };
    }
    case 'edit_file': {
      const target = confinePath(cwd, String(args.path ?? ''));
      if (!existsSync(target)) return { output: '文件不存在' };
      const oldText = readFileSync(target, 'utf8');
      const needle = String(args.target ?? '');
      if (!needle || !oldText.includes(needle)) return { output: '未在文件中找到匹配的目标文本' };
      const updated = oldText.replace(needle, String(args.replacement ?? ''));
      writeFileSync(target, updated, 'utf8');
      const rel = relative(cwd, target).replaceAll('\\', '/') || '.';
      return { output: `已修改 ${rel}`, path: rel, action: 'edit' };
    }
    case 'run_command': {
      const command = String(args.command ?? '').trim();
      if (!command) return { output: '命令不能为空', action: 'cmd' };
      return { output: await runShell(command, cwd, signal), action: 'cmd' };
    }
    default:
      return { output: `未知工具：${name}` };
  }
}

interface ToolCallAcc {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

interface ChatCompletionPayload {
  choices?: Array<{
    finish_reason?: string | null;
    message?: {
      content?: string | null;
      tool_calls?: ToolCallAcc[];
    };
  }>;
  error?: { message?: string };
}

interface StreamDeltaChunk {
  choices?: Array<{
    finish_reason?: string | null;
    delta?: {
      content?: string | null;
      reasoning_content?: string | null;
      tool_calls?: Array<{
        index?: number;
        id?: string;
        type?: 'function';
        function?: { name?: string; arguments?: string };
      }>;
    };
  }>;
  error?: { message?: string };
}

async function readCompletionResponse(
  res: Response,
  onDelta: (chunk: string) => void,
): Promise<{ content: string; finishReason: string | null; toolCalls: ToolCallAcc[] }> {
  const ctype = (res.headers.get('content-type') ?? '').toLowerCase();
  if (!ctype.includes('text/event-stream') || !res.body) {
    const rawText = await res.text();
    let parsed: ChatCompletionPayload;
    try {
      parsed = JSON.parse(rawText) as ChatCompletionPayload;
    } catch {
      throw new Error(`DeepSeek API 响应解析失败 (HTTP ${String(res.status)})`);
    }
    if (!res.ok) {
      throw new Error(parsed.error?.message || `DeepSeek API 返回 HTTP ${String(res.status)}`);
    }
    const choice = parsed.choices?.[0];
    const msg = choice?.message;
    if (!msg) throw new Error('DeepSeek API 未返回有效消息');
    const content = msg.content ?? '';
    if (content && (msg.tool_calls?.length ?? 0) === 0) onDelta(content);
    return {
      content,
      finishReason: choice?.finish_reason ?? null,
      toolCalls: msg.tool_calls ?? [],
    };
  }

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`DeepSeek API 返回 HTTP ${String(res.status)}：${errText.slice(0, 300)}`);
  }

  const decoder = new TextDecoder();
  const reader = res.body.getReader();
  let buffer = '';
  let content = '';
  let finishReason: string | null = null;
  const toolMap = new Map<number, ToolCallAcc>();

  const processLine = (line: string) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith('data:')) return;
    const data = trimmed.slice(5).trim();
    if (!data || data === '[DONE]') return;
    let chunk: StreamDeltaChunk;
    try {
      chunk = JSON.parse(data) as StreamDeltaChunk;
    } catch {
      return;
    }
    if (chunk.error?.message) {
      throw new Error(chunk.error.message);
    }
    const choice = chunk.choices?.[0];
    if (!choice) return;
    if (choice.finish_reason) finishReason = choice.finish_reason;
    const delta = choice.delta;
    if (!delta) return;
    if (typeof delta.content === 'string' && delta.content) {
      content += delta.content;
      onDelta(delta.content);
    }
    for (const tc of delta.tool_calls ?? []) {
      const idx = typeof tc.index === 'number' ? tc.index : 0;
      let acc = toolMap.get(idx);
      if (!acc) {
        acc = {
          id: tc.id || `call_${idx}`,
          type: 'function',
          function: { name: '', arguments: '' },
        };
        toolMap.set(idx, acc);
      }
      if (tc.id) acc.id = tc.id;
      if (tc.function?.name) acc.function.name += tc.function.name;
      if (tc.function?.arguments) acc.function.arguments += tc.function.arguments;
    }
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/u);
      buffer = lines.pop() ?? '';
      for (const line of lines) processLine(line);
    }
    if (buffer.trim()) processLine(buffer);
  } finally {
    reader.releaseLock();
  }

  const toolCalls = [...toolMap.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, v]) => v);
  return { content, finishReason, toolCalls };
}

export async function runStandaloneDeepSeekAgent(request: DeepSeekAgentRequest): Promise<DeepSeekAgentOutput> {
  const endpoint = `${request.baseUrl.replace(/\/+$/u, '')}/chat/completions`;
  const modelId = normalizeModelId(request.model);

  const messages: Array<Record<string, unknown>> = [
    {
      role: 'system',
      content: request.systemPrompt ?? `你是 Jws Studio 内置的 DeepSeek 助手，当前关联工作区为 ${request.cwd}。请根据用户需求自然对话、分析资料，或在需要时调用工具读取/修改代码、编写文档与交互式 HTML 产品演示并运行验证命令；涉及文件或运行结果时仅陈述真实观测，使用简体中文简洁回复。`,
    },
    ...(request.history ?? []).slice(-10).map(h => ({ role: h.role, content: h.content })),
    { role: 'user', content: request.prompt },
  ];

  request.onEvent?.({ kind: 'status', text: `正在调用 DeepSeek (${modelId})…` });

  const maxSteps = typeof request.maxSteps === 'number' && Number.isFinite(request.maxSteps)
    ? Math.max(1, Math.min(64, Math.floor(request.maxSteps)))
    : 36;

  let finishReason: string | null = null;
  for (let step = 0; step < maxSteps; step++) {
    if (request.signal?.aborted) throw new Error('任务已由用户取消');

    const res = await fetch(endpoint, {
      method: 'POST',
      signal: AbortSignal.any([
        AbortSignal.timeout(Math.min(request.timeoutMs, 180_000)),
        ...(request.signal ? [request.signal] : []),
      ]),
      headers: {
        authorization: `Bearer ${request.apiKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: modelId,
        messages,
        stream: true,
        ...(request.disableTools ? {} : { tools: TOOLS }),
        temperature: 0.2,
      }),
    });

    const parsed = await readCompletionResponse(res, delta => {
      request.onEvent?.({ kind: 'delta', text: delta });
    });
    finishReason = parsed.finishReason;

    const toolCalls = parsed.toolCalls;
    if (toolCalls.length === 0) {
      const content = parsed.content.trim();
      // finish_reason=length 表示模型输出被服务端截断，此时即使没有工具调用也不能视为完成。
      const outputTruncated = finishReason === 'length';
      if (outputTruncated) {
        request.onEvent?.({ kind: 'status', text: '模型输出被截断 (finish_reason=length)，本轮结果不完整。' });
      }
      return {
        finalResponse: content || '（已完成执行，无文本输出）',
        finishReason,
        truncated: outputTruncated,
        stepsUsed: step + 1,
      };
    }

    messages.push({
      role: 'assistant',
      content: parsed.content ?? '',
      tool_calls: toolCalls,
    });

    for (const call of toolCalls) {
      const toolName = call.function?.name ?? 'unknown';
      const meta = parseToolMeta(toolName, call.function?.arguments ?? '{}');
      request.onEvent?.({
        kind: 'tool_start',
        name: toolName,
        ...(meta.path ? { path: meta.path } : {}),
        ...(meta.action ? { action: meta.action } : {}),
        text: meta.path ? `正在 ${toolName}：${meta.path}` : `调用工具 ${toolName}`,
      });
      let outcome: ToolExecOutcome;
      try {
        outcome = await executeTool(toolName, call.function?.arguments ?? '{}', request.cwd, request.signal);
      } catch (error) {
        outcome = { output: `执行失败：${error instanceof Error ? error.message : String(error)}` };
      }
      request.onEvent?.({
        kind: 'tool_done',
        name: toolName,
        ...(outcome.path ? { path: outcome.path } : meta.path ? { path: meta.path } : {}),
        ...(outcome.action ? { action: outcome.action } : meta.action ? { action: meta.action } : {}),
        text: outcome.path ? `完成 ${toolName}：${outcome.path}` : `完成 ${toolName}`,
      });
      messages.push({
        role: 'tool',
        tool_call_id: call.id,
        content: outcome.output,
      });
    }
  }

  request.onEvent?.({ kind: 'status', text: `已达到单轮工具调用上限 (${maxSteps} 步)，正在汇总当前进展…` });
  messages.push({
    role: 'user',
    content: '工具调用步数已达到本轮上限，请停止继续调用任何工具，仅基于以上已读取和执行的真实结果，清晰总结：1) 已完成的工作与改动文件；2) 已验证的结果；3) 尚未完成、需要下一轮继续推进的事项。',
  });
  try {
    const summaryRes = await fetch(endpoint, {
      method: 'POST',
      signal: AbortSignal.any([
        AbortSignal.timeout(Math.min(request.timeoutMs, 120_000)),
        ...(request.signal ? [request.signal] : []),
      ]),
      headers: {
        authorization: `Bearer ${request.apiKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: modelId,
        messages,
        stream: true,
        temperature: 0.2,
      }),
    });
    const summaryParsed = await readCompletionResponse(summaryRes, delta => {
      request.onEvent?.({ kind: 'delta', text: delta });
    });
    const summaryText = summaryParsed.content.trim();
    if (summaryText) {
      return {
        finalResponse: summaryText,
        finishReason: 'length',
        truncated: true,
        stepsUsed: maxSteps,
      };
    }
  } catch { /* fall back to static notice */ }

  return {
    finalResponse: '已达到单轮最大工具调用步数上限，请查看上方已完成的工具记录并继续追问。',
    finishReason: 'length',
    truncated: true,
    stepsUsed: maxSteps,
  };
}
