import { spawn } from 'node:child_process';
import type { StudioConfig } from './config.ts';
import { runStandaloneDeepSeekAgent, type AgentStreamEvent } from './deepseek-agent.ts';
import { resolveAntigravityExecutable, resolveCodexExecutable, resolveDeepSeekCredentials } from './executables.ts';
import type { TrafficGuard } from './traffic.ts';
import type { AgentToolRegistry } from './agent-tools.ts';

export type { AgentStreamEvent };

export interface DeepSeekRunRequest {
  cwd: string;
  prompt: string;
  history?: Array<{ role: 'user' | 'assistant'; content: string }>;
  model?: string;
  maxSteps?: number;
  disableTools?: boolean;
  toolRegistry?: AgentToolRegistry;
  systemPrompt?: string;
  threadId?: string;
  projectId?: string;
  domainId?: string;
  signal?: AbortSignal;
  onEvent?: (event: AgentStreamEvent) => void;
}

export interface DeepSeekRunOutput {
  finalResponse: string;
  finishReason: string | null;
  truncated?: boolean;
  stepsUsed?: number;
}

export interface CliRunRequest {
  cwd: string;
  prompt: string;
  role: 'plan' | 'review';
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
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolveRun, rejectRun) => {
    if (signal?.aborted) {
      rejectRun(new Error('任务已取消'));
      return;
    }
    const needsShell = process.platform === 'win32' && /\.(cmd|bat)$/iu.test(executable);
    const spawnCmd = needsShell ? (process.env.ComSpec ?? 'cmd.exe') : executable;
    const spawnArgs = needsShell ? ['/d', '/s', '/c', executable, ...args] : [...args];

    const env = { ...process.env };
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

    async runDeepSeek(request) {
      const creds = resolveDeepSeekCredentials(config);
      if (!creds) {
        throw new Error('未找到可用的 DeepSeek API Key，请配置 Jws/hub/model-api.env 或 DEEPSEEK_API_KEY');
      }
      const modelName = request.model || creds.model || config.defaultModel;
      const run = async () => await runStandaloneDeepSeekAgent({
        cwd: request.cwd,
        prompt: request.prompt,
        history: request.history,
        apiKey: creds.apiKey,
        baseUrl: creds.baseUrl,
        model: modelName,
        timeoutMs: config.commandTimeoutMs,
        maxSteps: request.maxSteps,
        disableTools: request.disableTools,
        toolRegistry: request.toolRegistry,
        systemPrompt: request.systemPrompt,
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
