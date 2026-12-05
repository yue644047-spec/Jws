import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { DomainRegistry, RoutedSubtask } from './domains/index.ts';
import type { StudioService } from './studio.ts';
import type { ThreadMode } from './types.ts';

export type OrchestratedStepStatus = 'pending' | 'running' | 'completed' | 'waiting_human' | 'failed';

export interface OrchestratedStep {
  id: string;
  domainId: string;
  domainName: string;
  instruction: string;
  dependsOn: string[];
  status: OrchestratedStepStatus;
  threadId: string | null;
  summary: string;
  error: string | null;
}

export interface OrchestratedRun {
  id: string;
  title: string;
  rawText: string;
  cwd: string;
  projectId: string | null;
  mode: ThreadMode;
  status: 'running' | 'completed' | 'waiting_human' | 'failed';
  steps: OrchestratedStep[];
  createdAt: number;
  updatedAt: number;
}

function atomicWriteJson(targetPath: string, data: unknown): void {
  mkdirSync(resolve(targetPath, '..'), { recursive: true });
  const tmp = `${targetPath}.${randomUUID()}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
  renameSync(tmp, targetPath);
}

/**
 * Multi-domain AI collaboration orchestrator.
 * Breaks composite requests into domain steps and drives each step through StudioService's auto-advance loop.
 */
export class DomainOrchestrator {
  private readonly filePath: string;
  private readonly studio: StudioService;
  private readonly domains: DomainRegistry;
  private runs: OrchestratedRun[] = [];

  constructor(studioDataDir: string, studio: StudioService, domains: DomainRegistry) {
    this.filePath = join(studioDataDir, 'orchestrations.json');
    this.studio = studio;
    this.domains = domains;
    this.load();
  }

  private load(): void {
    if (!existsSync(this.filePath)) return;
    try {
      const raw = JSON.parse(readFileSync(this.filePath, 'utf8')) as unknown;
      if (Array.isArray(raw)) {
        this.runs = raw.slice(-100) as OrchestratedRun[];
      }
    } catch { /* ignore unreadable store */ }
  }

  private persist(): void {
    try {
      atomicWriteJson(this.filePath, this.runs.slice(-100));
    } catch { /* best-effort */ }
  }

  listRuns(): OrchestratedRun[] {
    // Refresh live thread statuses from StudioService
    let dirty = false;
    for (const run of this.runs) {
      let anyRunning = false;
      let anyFailed = false;
      let anyWaiting = false;
      let allCompleted = run.steps.length > 0;

      for (const step of run.steps) {
        if (step.threadId) {
          try {
            const t = this.studio.getThread(step.threadId);
            const mapped: OrchestratedStepStatus =
              t.status === 'completed'
                ? 'completed'
                : t.status === 'waiting_human'
                  ? 'waiting_human'
                  : t.status === 'failed' || t.status === 'cancelled'
                    ? 'failed'
                    : t.status === 'running'
                      ? 'running'
                      : step.status;
            if (mapped !== step.status) {
              step.status = mapped;
              dirty = true;
            }
            if (t.lastError && step.error !== t.lastError) {
              step.error = t.lastError;
              dirty = true;
            }
            const lastAssistant = [...t.messages].reverse().find(m => m.role === 'assistant');
            if (lastAssistant?.text && !step.summary) {
              step.summary = lastAssistant.text.slice(0, 200);
              dirty = true;
            }
          } catch { /* thread may have been deleted */ }
        }
        if (step.status === 'running') anyRunning = true;
        if (step.status === 'failed') anyFailed = true;
        if (step.status === 'waiting_human') anyWaiting = true;
        if (step.status !== 'completed') allCompleted = false;
      }

      const nextStatus: OrchestratedRun['status'] = anyWaiting
        ? 'waiting_human'
        : anyFailed
          ? 'failed'
          : anyRunning
            ? 'running'
            : allCompleted
              ? 'completed'
              : run.status;
      if (nextStatus !== run.status) {
        run.status = nextStatus;
        run.updatedAt = Date.now();
        dirty = true;
      }
    }
    if (dirty) this.persist();
    return structuredClone([...this.runs].sort((a, b) => b.updatedAt - a.updatedAt));
  }

  startRun(input: {
    text: string;
    cwd: string;
    projectId?: string;
    mode?: ThreadMode;
    preferredDomain?: string;
  }): OrchestratedRun {
    const text = input.text.trim();
    if (!text) throw new Error('协作需求不能为空');

    const plan = this.domains.route(text, input.preferredDomain);
    const now = Date.now();
    const run: OrchestratedRun = {
      id: randomUUID(),
      title: text.replace(/\s+/gu, ' ').slice(0, 48),
      rawText: text,
      cwd: input.cwd,
      projectId: input.projectId ?? null,
      mode: input.mode ?? 'pipeline',
      status: 'running',
      steps: plan.subtasks.map((sub: RoutedSubtask) => ({
        id: randomUUID(),
        domainId: sub.domainId,
        domainName: sub.domainName,
        instruction: sub.instruction,
        dependsOn: sub.dependsOn,
        status: 'pending',
        threadId: null,
        summary: '',
        error: null,
      })),
      createdAt: now,
      updatedAt: now,
    };

    this.runs.push(run);
    this.persist();
    void this.driveRun(run);
    return structuredClone(run);
  }

  private async driveRun(run: OrchestratedRun): Promise<void> {
    const priorSummaries: string[] = [];

    for (let i = 0; i < run.steps.length; i++) {
      const step = run.steps[i]!;
      const domainSpec = this.domains.get(step.domainId);
      step.status = 'running';
      run.updatedAt = Date.now();
      this.persist();

      try {
        const thread = this.studio.createThread({
          projectId: run.projectId ?? undefined,
          cwd: run.cwd,
          title: `[${step.domainName}] ${run.title.slice(0, 28)}`,
          mode: run.mode,
          autoAdvance: {
            enabled: true,
            maxAutoRounds: domainSpec?.defaultMaxAutoRounds ?? 4,
            maxStagnantRounds: 2,
            tokenBudget: domainSpec?.defaultBudgetTokens,
          },
        });
        step.threadId = thread.id;
        this.persist();

        const stepPrompt = [
          `你正在执行跨领域协作任务中的第 ${i + 1}/${run.steps.length} 个领域角色：【${step.domainName} (${step.domainId})】。`,
          domainSpec ? `领域规范：${domainSpec.systemGuidance}` : '',
          priorSummaries.length > 0 ? `\n【上游领域已完成成果】\n${priorSummaries.join('\n')}` : '',
          `\n【原始协作需求】\n${run.rawText}`,
          `\n【当前角色交付要求】\n${step.instruction}`,
        ].filter(Boolean).join('\n');

        this.studio.sendMessage(thread.id, { text: stepPrompt, mode: run.mode });

        const finalThread = await this.waitForThreadDone(thread.id);
        const lastReply = [...finalThread.messages].reverse().find(m => m.role === 'assistant')?.text ?? '';
        step.summary = lastReply.slice(0, 320);

        if (finalThread.status === 'completed') {
          step.status = 'completed';
          priorSummaries.push(`- [${step.domainName}] ${step.summary.replace(/\s+/gu, ' ').slice(0, 240)}`);
        } else if (finalThread.status === 'waiting_human') {
          step.status = 'waiting_human';
          step.error = finalThread.pauseReason ?? '等待人工放行';
          run.status = 'waiting_human';
          run.updatedAt = Date.now();
          this.persist();
          return;
        } else {
          step.status = 'failed';
          step.error = finalThread.lastError ?? `线程状态：${finalThread.status}`;
          run.status = 'failed';
          run.updatedAt = Date.now();
          this.persist();
          return;
        }
      } catch (err) {
        step.status = 'failed';
        step.error = err instanceof Error ? err.message : '协作步骤执行失败';
        run.status = 'failed';
        run.updatedAt = Date.now();
        this.persist();
        return;
      }
    }

    run.status = 'completed';
    run.updatedAt = Date.now();
    this.persist();
  }

  private waitForThreadDone(threadId: string, timeoutMs = 900_000): Promise<ReturnType<StudioService['getThread']>> {
    return new Promise((resolveDone, rejectDone) => {
      const deadline = Date.now() + timeoutMs;
      const poll = () => {
        try {
          const t = this.studio.getThread(threadId);
          if (t.status !== 'running' && t.status !== 'idle') {
            resolveDone(t);
            return;
          }
          if (Date.now() > deadline) {
            rejectDone(new Error('等待协作子线程完成超时'));
            return;
          }
          setTimeout(poll, 250);
        } catch (err) {
          rejectDone(err);
        }
      };
      setTimeout(poll, 120);
    });
  }
}
