import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { StudioConfig } from './config.ts';
import { runStandaloneDeepSeekAgent, normalizeModelId, type AgentStreamEvent } from './deepseek-agent.ts';
import { resolveAntigravityExecutable, resolveCodexExecutable, resolveDeepSeekCredentials, resolveTraeExecutable } from './executables.ts';
import { ensureTraeAgentBashPatch } from './trae-patch.ts';
import type { TrafficGuard } from './traffic.ts';
import type { AgentToolRegistry } from './agent-tools.ts';

export type { AgentStreamEvent };

export interface DeepSeekRunRequest {
  cwd: string;
  prompt: string;
  history?: Array<{ role: 'user' | 'assistant'; content: string }>;
  model?: string;
  maxSteps?: number;
  maxContinuations?: number;
  disableTools?: boolean;
  toolRegistry?: AgentToolRegistry;
  systemPrompt?: string;
  threadId?: string;
  projectId?: string;
  domainId?: string;
  /** 图片附件（data URL 形式），走多模态内容块，不拼进 prompt 文本。 */
  images?: Array<{ mime: string; base64: string; name?: string }>;
  signal?: AbortSignal;
  onEvent?: (event: AgentStreamEvent) => void;
}

export interface DeepSeekRunOutput {
  finalResponse: string;
  finishReason: string | null;
  truncated?: boolean;
  stepsUsed?: number;
  continuationsUsed?: number;
  stopReason?: 'step_limit' | 'output_limit';
}

export interface TraeConfigInput {
  apiKey: string;
  baseUrl: string;
  model: string;
  maxSteps: number;
  /** 工具清单；缺省按平台推导（见 defaultTraeTools）。 */
  tools?: string[];
}

/**
 * 按平台推导 trae-cli 的工具清单。
 *
 * 两个平台都保留 bash：Trae 要承担开发就得能跑构建和测试，没有 shell 等于写完代码
 * 无法自证。Windows 下原本必须剔除 bash（`.decode()` 严格 UTF-8 解不了 cmd.exe 的
 * GBK 输出），现在改由 `trae-patch.ts` 在运行前打上容忍补丁解决，见 runTrae。
 */
export function defaultTraeTools(_platform: NodeJS.Platform = process.platform): string[] {
  return ['bash', 'str_replace_based_edit_tool', 'sequentialthinking', 'task_done'];
}

/**
 * 生成 trae-cli 需要的 YAML 配置。
 * 注意：PyYAML 读不到带 BOM 的首个顶层键，写盘时必须用无 BOM 的 UTF-8。
 */
export function buildTraeConfigYaml(input: TraeConfigInput): string {
  const pad = '  ';
  const tools = input.tools ?? defaultTraeTools();
  return [
    'agents:',
    `${pad}trae_agent:`,
    `${pad}${pad}enable_lakeview: false`,
    `${pad}${pad}model: jws_model`,
    `${pad}${pad}max_steps: ${String(input.maxSteps)}`,
    `${pad}${pad}tools:`,
    ...tools.map(tool => `${pad}${pad}${pad}- ${tool}`),
    'model_providers:',
    `${pad}deepseek_openai:`,
    `${pad}${pad}api_key: ${JSON.stringify(input.apiKey)}`,
    // 必须走 openrouter（=Chat Completions 兼容实现）而不是 openai（=Responses API）：
    // trae-agent 的 openai 通道调用 `client.responses.create`，而 DeepSeek 只兼容
    // Chat Completions，工具结果回传时服务端报 400 "No tool output found for tool call"，
    // 实测第 2 步必挂。换成 Chat Completions 后同一任务 8 步跑通。
    `${pad}${pad}provider: openrouter`,
    `${pad}${pad}base_url: ${input.baseUrl}`,
    'models:',
    `${pad}jws_model:`,
    `${pad}${pad}model_provider: deepseek_openai`,
    `${pad}${pad}model: ${input.model}`,
    `${pad}${pad}max_tokens: 8192`,
    `${pad}${pad}temperature: 0.2`,
    `${pad}${pad}top_p: 0.9`,
    `${pad}${pad}top_k: 0`,
    // 必须关并行：trae-agent 的 bash 工具是单个持久会话，一旦模型在同一轮同时发
    // `restart:true` 与普通命令，restart 会先 stop 掉会话，另一条命令就会撞上
    // "Session has not started."，随后整轮 tool_result 残缺被服务端以
    // 400 "No tool output found for tool call" 驳回。串行化后该竞态消失。
    `${pad}${pad}parallel_tool_calls: false`,
    `${pad}${pad}max_retries: 3`,
    '',
  ].join('\n');
}

export interface TraePromptOptions {
  platform?: NodeJS.Platform;
  tools?: string[];
}

/**
 * 给 trae-cli 的任务正文追加执行约束，逐条对应实测踩到的坑：
 * 1. `task_done` 的 parameters 为空列表，final_result 取的是同一轮回复的 content，
 *    模型若只发 task_done 不写正文，就会得到 success=true + 空结论。
 * 2. 没有 bash 时必须讲清怎么读文件，否则模型会反复试探不存在的 shell。
 */
export function buildTraeTaskPrompt(prompt: string, options: TraePromptOptions = {}): string {
  const platform = options.platform ?? process.platform;
  const tools = options.tools ?? defaultTraeTools(platform);
  const rules = [
    '（执行约束，必须遵守）',
    '1. 最终结论必须完整写在你这一轮回复的正文里；给出最终答复时先输出正文，再调用 task_done。',
    '2. task_done 不接受任何参数，不要把结论放进参数里，否则系统读不到你的结论。',
  ];
  if (tools.includes('bash')) {
    rules.push(platform === 'win32'
      ? '3. 当前是 Windows，bash 工具底层是 cmd.exe（不是 bash）：请用 dir /b、type <文件>、findstr 等 Windows 命令，不要用 ls/pwd/grep/cat。'
      : '3. 请使用当前系统可用的 shell 命令，不要假定是 bash。');
    rules.push('4. 同一轮只发一个工具调用，不要并行执行命令或并行重启 shell。');
  } else {
    rules.push('3. 当前没有 shell 工具：只能用 str_replace_based_edit_tool 的 command="view" 读取文件，file_path 必须是绝对路径；不要尝试 ls/cat/grep。');
    rules.push('4. 同一轮只发一个工具调用。');
  }
  return `${prompt}\n\n${rules.join('\n')}`;
}

export interface TraeTrajectorySummary {
  success: boolean;
  finalResult: string;
  lastError: string | null;
  steps: number;
}

/** 解析 trae-cli 的轨迹文件：final_result 是它的最终答复，success 表示是否正常收尾。 */
export function parseTraeTrajectory(raw: string): TraeTrajectorySummary {
  const empty: TraeTrajectorySummary = { success: false, finalResult: '', lastError: null, steps: 0 };
  if (!raw.trim()) return empty;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return empty;
  }
  if (!parsed || typeof parsed !== 'object') return empty;
  const record = parsed as Record<string, unknown>;
  const steps = Array.isArray(record.agent_steps) ? record.agent_steps : [];
  let lastError: string | null = null;
  for (const step of steps) {
    if (!step || typeof step !== 'object') continue;
    const err = (step as Record<string, unknown>).error;
    if (typeof err === 'string' && err.trim()) lastError = err.trim();
  }
  const finalResult = typeof record.final_result === 'string' ? record.final_result : '';
  // trae-agent 的 task_done 工具不接收参数，final_result 取的是“调用 task_done 那一轮
  // 回复的正文”。模型偶尔会把正文留空只发 task_done，导致 success 为真但结论为空；
  // 这里回退到轨迹里最后一条非空正文，避免把可用的复核结论误判成失败。
  let fallback = '';
  if (!finalResult.trim()) {
    for (const step of steps) {
      if (!step || typeof step !== 'object') continue;
      const response = (step as Record<string, unknown>).llm_response;
      if (!response || typeof response !== 'object') continue;
      const content = (response as Record<string, unknown>).content;
      if (typeof content === 'string' && content.trim()) fallback = content.trim();
    }
  }
  return {
    success: record.success === true,
    finalResult: finalResult.trim() ? finalResult : fallback,
    lastError,
    steps: steps.length,
  };
}

export interface CliRunRequest {
  cwd: string;
  prompt: string;
  role: 'plan' | 'review' | 'dev';
  threadId?: string;
  projectId?: string;
  domainId?: string;
  signal?: AbortSignal;
  onProgress?: (line: string) => void;
  onEvent?: (event: AgentStreamEvent) => void;
}

export interface PipelineRunners {
  runCodex(request: CliRunRequest): Promise<string>;
  runAntigravity(request: CliRunRequest): Promise<string>;
  /** Trae Agent CLI（可选第四道 agent）；未实现时流水线会跳过 Trae 验收阶段。 */
  runTrae?(request: CliRunRequest): Promise<string>;
  runDeepSeek(request: DeepSeekRunRequest): Promise<DeepSeekRunOutput>;
  dispose(): Promise<void>;
}

function killTree(pid: number | undefined): void {
  if (!pid) return;
  if (process.platform === 'win32') {
    spawn('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    return;
  }
  try { process.kill(pid, 'SIGTERM'); } catch { /* already dead */ }
}

function runProcessWithStdin(
  executable: string,
  args: readonly string[],
  cwd: string,
  stdinText: string,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  onChunk?: (text: string) => void,
  extraEnv?: NodeJS.ProcessEnv,
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolveRun, rejectRun) => {
    if (signal?.aborted) {
      rejectRun(new Error('任务已取消'));
      return;
    }
    const needsShell = process.platform === 'win32' && /\.(cmd|bat)$/iu.test(executable);
    const spawnCmd = needsShell ? (process.env.ComSpec ?? 'cmd.exe') : executable;
    const spawnArgs = needsShell ? ['/d', '/s', '/c', executable, ...args] : [...args];

    const env = { ...process.env, ...extraEnv };
    delete env.ELECTRON_RUN_AS_NODE;

    const child = spawn(spawnCmd, spawnArgs, {
      cwd,
      env,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };

    const finish = (err: Error | null) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) rejectRun(err);
      else resolveRun({ stdout, stderr });
    };

    const onAbort = () => {
      killTree(child.pid);
      finish(new Error('任务已由用户取消'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      killTree(child.pid);
      finish(new Error('执行超时（超过设定时限）'));
    }, timeoutMs);

    child.stdout.on('data', chunk => {
      const s = String(chunk);
      stdout += s;
      onChunk?.(s);
    });
    child.stderr.on('data', chunk => {
      const s = String(chunk);
      stderr = (stderr + s).slice(-16000);
      onChunk?.(s);
    });
    child.once('error', error => finish(error));
    child.once('close', code => {
      if (code === 0) finish(null);
      else finish(new Error((stderr.trim() || stdout.trim() || `进程退出码 ${String(code)}`).slice(-1800)));
    });

    child.stdin.write(stdinText);
    child.stdin.end();
  });
}

export function createPipelineRunners(config: StudioConfig, traffic?: TrafficGuard): PipelineRunners {
  return {
    async runCodex(request) {
      const exe = resolveCodexExecutable();
      if (!exe) throw new Error('未找到 Codex CLI，请先安装或登录 Codex');
      const run = async (): Promise<string> => {
        const sandbox = request.role === 'plan' ? 'read-only' : 'workspace-write';
        const args = ['exec', '--json', '--skip-git-repo-check', '--sandbox', sandbox, '-'];
        let lineBuffer = '';
        let lastAgentMessage = '';
        const plainLines: string[] = [];

        const handleCodexLine = (rawLine: string, emitLive: boolean) => {
          const trimmed = rawLine.trim();
          if (!trimmed) return;
          let parsed: Record<string, unknown> | null = null;
          try {
            const obj = JSON.parse(trimmed) as unknown;
            if (obj && typeof obj === 'object') parsed = obj as Record<string, unknown>;
          } catch {
            plainLines.push(trimmed);
            if (emitLive) {
              request.onProgress?.(trimmed);
              request.onEvent?.({ kind: 'status', text: trimmed.slice(-200) });
            }
            return;
          }
          if (!parsed) return;
          const evType = typeof parsed.type === 'string' ? parsed.type : '';
          const item = parsed.item && typeof parsed.item === 'object' ? (parsed.item as Record<string, unknown>) : null;

          if (evType === 'turn.started' && emitLive) {
            const msg = 'Codex 已启动分析回合…';
            request.onProgress?.(msg);
            request.onEvent?.({ kind: 'status', text: msg });
            return;
          }
          if (!item) return;
          const itemType = typeof item.type === 'string' ? item.type : '';

          if (evType === 'item.started' && emitLive) {
            if (itemType === 'command_execution') {
              const cmd = typeof item.command === 'string' ? item.command.trim() : '命令';
              const text = `执行命令：${cmd.slice(0, 140)}`;
              request.onProgress?.(text);
              request.onEvent?.({ kind: 'tool_start', name: 'run_command', action: 'cmd', text });
            } else if (itemType === 'file_change') {
              const text = '正在修改工作区文件…';
              request.onProgress?.(text);
              request.onEvent?.({ kind: 'tool_start', name: 'edit_file', action: 'edit', text });
            } else if (itemType === 'mcp_tool_call' || itemType === 'web_search') {
              const name = typeof item.tool === 'string' ? item.tool : itemType;
              const text = `调用工具：${name}`;
              request.onProgress?.(text);
              request.onEvent?.({ kind: 'tool_start', name, text });
            }
            return;
          }

          if (evType === 'item.completed') {
            if (itemType === 'agent_message' && typeof item.text === 'string' && item.text.trim()) {
              lastAgentMessage = item.text.trim();
              if (emitLive) {
                const snippet = lastAgentMessage.split(/\r?\n/u).filter(Boolean).pop() ?? lastAgentMessage;
                request.onProgress?.(snippet.slice(-200));
                request.onEvent?.({ kind: 'status', text: `已生成回复片段：${snippet.slice(0, 120)}` });
              }
            } else if (emitLive && itemType === 'reasoning' && typeof item.text === 'string' && item.text.trim()) {
              const summary = item.text.trim().replace(/\s+/gu, ' ').slice(0, 160);
              request.onProgress?.(`思考：${summary}`);
              request.onEvent?.({ kind: 'status', text: `思考：${summary}` });
            } else if (emitLive && itemType === 'command_execution') {
              const cmd = typeof item.command === 'string' ? item.command.trim() : '命令';
              const code = typeof item.exit_code === 'number' ? item.exit_code : 0;
              const text = `完成命令 (exit ${code})：${cmd.slice(0, 120)}`;
              request.onProgress?.(text);
              request.onEvent?.({ kind: 'tool_done', name: 'run_command', action: 'cmd', text });
            } else if (emitLive && itemType === 'file_change') {
              request.onEvent?.({ kind: 'tool_done', name: 'edit_file', action: 'edit', text: '完成文件修改' });
            } else if (emitLive && (itemType === 'mcp_tool_call' || itemType === 'web_search')) {
              const name = typeof item.tool === 'string' ? item.tool : itemType;
              request.onEvent?.({ kind: 'tool_done', name, text: `完成 ${name}` });
            }
          }
        };

        const { stdout } = await runProcessWithStdin(
          exe,
          args,
          request.cwd,
          request.prompt,
          config.commandTimeoutMs,
          request.signal,
          chunk => {
            lineBuffer += chunk;
            const lines = lineBuffer.split(/\r?\n/u);
            lineBuffer = lines.pop() ?? '';
            for (const line of lines) handleCodexLine(line, true);
          },
        );
        if (lineBuffer.trim()) handleCodexLine(lineBuffer, true);

        if (!lastAgentMessage) {
          for (const line of stdout.split(/\r?\n/u)) {
            handleCodexLine(line, false);
          }
        }

        const output = (lastAgentMessage || plainLines.join('\n')).trim();
        if (!output) throw new Error('Codex 未返回有效内容');
        return output;
      };
      if (!traffic) return await run();
      return await traffic.wrap({
        provider: 'codex',
        model: 'codex-cli',
        domainId: request.domainId ?? 'code',
        projectId: request.projectId,
        threadId: request.threadId,
        promptText: request.prompt,
        signal: request.signal,
      }, run);
    },

    async runAntigravity(request) {
      const exe = resolveAntigravityExecutable(config.jwsRoot);
      if (!exe) throw new Error('未找到 Antigravity CLI (agy / antigravity.exe)');
      const run = async (): Promise<string> => {
        const args = [
          '--input-format', 'stream-json',
          '--output-format', 'stream-json',
          '--dangerously-skip-permissions',
          '--sandbox',
          '--add-dir', request.cwd,
        ];
        const payload = JSON.stringify({ event: 'user', message: { content: request.prompt } }) + '\n';
        let liveResponse = '';
        const { stdout } = await runProcessWithStdin(
          exe,
          args,
          request.cwd,
          payload,
          config.commandTimeoutMs,
          request.signal,
          chunk => {
            for (const raw of chunk.split(/\r?\n/u)) {
              if (!raw.trim()) continue;
              try {
                const ev = JSON.parse(raw) as Record<string, unknown>;
                if (ev.event === 'assistant' && typeof ev.text === 'string') {
                  liveResponse += ev.text;
                  request.onProgress?.(ev.text);
                } else if (ev.event === 'step_update' && ev.step_update && typeof ev.step_update === 'object') {
                  const su = ev.step_update as Record<string, unknown>;
                  if (su.step_type === 'agent_response' && typeof su.text_delta === 'string') {
                    liveResponse += su.text_delta;
                    if (liveResponse.trim()) request.onProgress?.(liveResponse.trim().slice(-240));
                  } else if (su.step_type === 'tool' && typeof su.tool_name === 'string') {
                    const toolName = su.tool_name;
                    const state = typeof su.state === 'string' ? su.state : '';
                    const text = state === 'DONE' || state === 'ERROR'
                      ? `Antigravity 完成 ${toolName}`
                      : `Antigravity 正在调用 ${toolName}…`;
                    request.onProgress?.(text);
                    request.onEvent?.({
                      kind: state === 'DONE' || state === 'ERROR' ? 'tool_done' : 'tool_start',
                      name: toolName,
                      text,
                    });
                  }
                }
              } catch { /* partial line */ }
            }
          },
        );

        let response: string | null = null;
        let deniedNames: string[] = [];
        let streamedFallback = '';
        for (const line of stdout.split(/\r?\n/u)) {
          if (!line.trim()) continue;
          let parsed: unknown;
          try { parsed = JSON.parse(line); } catch { continue; }
          if (!parsed || typeof parsed !== 'object') continue;
          const record = parsed as Record<string, unknown>;
          if (record.event === 'assistant' && typeof record.text === 'string') {
            streamedFallback += record.text;
            continue;
          }
          if (record.event === 'step_update' && record.step_update && typeof record.step_update === 'object') {
            const su = record.step_update as Record<string, unknown>;
            if (su.step_type === 'agent_response' && typeof su.text_delta === 'string') {
              streamedFallback += su.text_delta;
            }
            continue;
          }
          if (record.event !== 'result') continue;
          const res = record.result as Record<string, unknown> | undefined;
          if (!res || res.status !== 'SUCCESS' || typeof res.response !== 'string') {
            throw new Error('Antigravity 未成功完成验收，请检查登录与网络状态');
          }
          if (Array.isArray(res.denied_actions)) {
            deniedNames = res.denied_actions
              .map(item => (item && typeof item === 'object' ? String((item as Record<string, unknown>).action ?? '') : ''))
              .filter(Boolean);
          }
          response = res.response;
        }
        const finalText = (response && response.trim()) ? response.trim() : streamedFallback.trim();
        if (!finalText) {
          if (deniedNames.length > 0) {
            throw new Error(`Antigravity 无头验收工具权限被拒绝 (${deniedNames.join(', ')})`);
          }
          throw new Error('Antigravity 未返回验收结果');
        }
        return finalText;
      };
      if (!traffic) return await run();
      return await traffic.wrap({
        provider: 'antigravity',
        model: 'antigravity-cli',
        domainId: request.domainId ?? 'code',
        projectId: request.projectId,
        threadId: request.threadId,
        promptText: request.prompt,
        signal: request.signal,
      }, run);
    },

    async runTrae(request) {
      const exe = resolveTraeExecutable();
      if (!exe) throw new Error('未找到 Trae Agent CLI（trae-cli），请先安装后再启用 Trae 验收');
      const creds = resolveDeepSeekCredentials(config);
      if (!creds) {
        throw new Error('Trae Agent 需要一个 OpenAI 兼容的模型凭证，未找到可用的 DeepSeek API Key');
      }
      const modelName = normalizeModelId(config.defaultModel);
      const maxSteps = config.traeMaxSteps;
      const runDir = join(config.studioDataDir, 'trae');
      mkdirSync(runDir, { recursive: true });
      const key = (request.threadId ?? 'adhoc').replace(/[^A-Za-z0-9_-]/gu, '').slice(-40) || 'adhoc';
      const stamp = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
      const configPath = join(runDir, `trae_config-${stamp}.yaml`);
      const taskPath = join(runDir, `task-${key}-${stamp}.md`);
      const trajectoryPath = join(runDir, `trajectory-${key}-${stamp}.json`);
      const tools = defaultTraeTools();
      // Windows 下 bash 工具需要本机补丁才能解码 cmd.exe 的 GBK 输出；补丁打不上就
      // 明确降级为「只能编辑文件、不能跑命令」，而不是让 agent 在半个坏工具上反复重试。
      const patch = ensureTraeAgentBashPatch({ apply: true });
      if (patch.status === 'not-found') {
        const bashIndex = tools.indexOf('bash');
        if (bashIndex >= 0) tools.splice(bashIndex, 1);
        request.onProgress?.(`${patch.message}；本轮禁用 bash 工具，Trae 将无法运行构建与测试`);
      }
      const finalPrompt = buildTraeTaskPrompt(request.prompt, { tools });
      writeFileSync(taskPath, finalPrompt, 'utf8');

      const args = [
        'run',
        '-f', taskPath,
        '-w', request.cwd,
        '--config-file', configPath,
        '-t', trajectoryPath,
        '-ct', 'simple',
        '--max-steps', String(maxSteps),
      ];

      const run = async (): Promise<string> => {
        // 配置里带明文 api_key：只在真正要跑子进程时才落盘，并在 finally 里删掉。
        writeFileSync(configPath, buildTraeConfigYaml({ apiKey: creds.apiKey, baseUrl: creds.baseUrl, model: modelName, maxSteps, tools }), 'utf8');
        const seenSteps = new Set<number>();
        const pollTrajectory = () => {
          let raw: string;
          try {
            raw = readFileSync(trajectoryPath, 'utf8');
          } catch {
            return;
          }
          let parsed: unknown;
          try {
            parsed = JSON.parse(raw) as unknown;
          } catch {
            return;
          }
          if (!parsed || typeof parsed !== 'object') return;
          const steps = (parsed as Record<string, unknown>).agent_steps;
          if (!Array.isArray(steps)) return;
          for (const step of steps) {
            if (!step || typeof step !== 'object') continue;
            const record = step as Record<string, unknown>;
            const stepNumber = typeof record.step_number === 'number' ? record.step_number : seenSteps.size + 1;
            if (seenSteps.has(stepNumber)) continue;
            seenSteps.add(stepNumber);
            const calls = Array.isArray(record.tool_calls) ? record.tool_calls : [];
            const names = [...new Set(calls
              .map(call => (call && typeof call === 'object' ? String((call as Record<string, unknown>).name ?? '') : ''))
              .filter(Boolean))];
            if (names.length === 0) continue;
            const label = `Trae 第 ${String(stepNumber)} 步完成：${names.join(', ')}`;
            request.onProgress?.(label);
            for (const name of names) request.onEvent?.({ kind: 'tool_done', name, text: label });
          }
        };

        const timer = setInterval(pollTrajectory, 2000);
        try {
          await runProcessWithStdin(
            exe,
            args,
            request.cwd,
            '',
            config.commandTimeoutMs,
            request.signal,
            chunk => {
              for (const raw of chunk.split(/\r?\n/u)) {
                const line = raw.trim();
                if (!line) continue;
                const stepMatch = /Step\s+(\d+)\s*:/u.exec(line);
                if (stepMatch) request.onProgress?.(`Trae Agent 正在执行第 ${stepMatch[1]} 步…`);
              }
            },
            // PYTHONUTF8 必须开：trae-cli 用默认编码读任务文件，中文 Windows 下默认是 GBK 会直接解码失败。
            { PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8', PYTHONUNBUFFERED: '1', NO_COLOR: '1', TERM: 'dumb', COLUMNS: '120' },
          );
        } finally {
          clearInterval(timer);
          // 配置文件里有明文 api_key，属于一次性启动参数：进程结束立刻删除，避免在数据目录堆积密钥副本。
          rmSync(configPath, { force: true });
        }
        pollTrajectory();

        const raw = existsSync(trajectoryPath) ? readFileSync(trajectoryPath, 'utf8') : '';
        const summary = parseTraeTrajectory(raw);
        if (!summary.success) {
          const detail = summary.lastError ? `：${summary.lastError}` : '';
          throw new Error(`Trae Agent 未成功完成（已执行 ${String(summary.steps)} 步）${detail}`.slice(0, 1800));
        }
        const text = summary.finalResult.trim();
        if (!text) throw new Error('Trae Agent 未返回有效内容');
        return text;
      };

      if (!traffic) return await run();
      return await traffic.wrap({
        provider: 'trae',
        model: `trae-cli:${modelName}`,
        domainId: request.domainId ?? 'code',
        projectId: request.projectId,
        threadId: request.threadId,
        promptText: request.prompt,
        signal: request.signal,
      }, run);
    },

    async runDeepSeek(request) {
      const creds = resolveDeepSeekCredentials(config);
      if (!creds) {
        throw new Error('未找到可用的 DeepSeek API Key，请配置 Jws/hub/model-api.env 或 DEEPSEEK_API_KEY');
      }
      // Keep current Flash/Pro IDs intact and migrate only retired aliases.
      const modelName = normalizeModelId(request.model || creds.model || config.defaultModel);
      const run = async () => await runStandaloneDeepSeekAgent({
        cwd: request.cwd,
        prompt: request.prompt,
        history: request.history,
        apiKey: creds.apiKey,
        baseUrl: creds.baseUrl,
        model: modelName,
        timeoutMs: config.commandTimeoutMs,
        maxSteps: request.maxSteps,
        maxContinuations: request.maxContinuations,
        disableTools: request.disableTools,
        toolRegistry: request.toolRegistry,
        systemPrompt: request.systemPrompt,
        images: request.images,
        signal: request.signal,
        onEvent: request.onEvent,
      });
      if (!traffic) return await run();
      return await traffic.wrap({
        provider: 'deepseek',
        model: modelName,
        domainId: request.domainId ?? 'code',
        projectId: request.projectId,
        threadId: request.threadId,
        promptText: `${request.systemPrompt ?? ''}\n${request.prompt}`,
        signal: request.signal,
        extractResponseText: res => (res as DeepSeekRunOutput)?.finalResponse ?? '',
      }, run);
    },

    async dispose() {},
  };
}
