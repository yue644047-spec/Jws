import { randomUUID } from 'node:crypto';
import { AgentCancelledError } from './agent-tools.ts';
import { AgentPluginError } from './agent-plugins.ts';
import type { AgentPlan, AgentQuestion, QuestionAnswer, QuestionOption } from '../shared/plugins.ts';
import type { PipelineThread } from './types.ts';

function cleanText(raw: unknown, label: string, max: number): string {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > max) throw new AgentPluginError(400, `${label}需为 1～${max} 字的文字`);
  return raw.trim();
}
function newQuestion(input: Record<string, unknown>): AgentQuestion {
  const question = cleanText(input.question, '问题', 2000);
  if (input.multiple !== undefined && typeof input.multiple !== 'boolean') throw new AgentPluginError(400, 'multiple 必须为布尔值');
  if (input.options !== undefined && (!Array.isArray(input.options) || input.options.length === 1 || input.options.length > 6)) throw new AgentPluginError(400, '选项需为空或包含 2～6 项');
  const options: QuestionOption[] = (input.options as unknown[] | undefined ?? []).map(raw => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new AgentPluginError(400, '选项格式不正确');
    const option = raw as Record<string, unknown>;
    return { label: cleanText(option.label, '选项名称', 100), ...(option.description ? { description: cleanText(option.description, '选项说明', 400) } : {}) };
  });
  if (new Set(options.map(o => o.label)).size !== options.length) throw new AgentPluginError(400, '选项名称不能重复');
  return { id: randomUUID(), question, options, multiple: input.multiple === true, status: 'pending', createdAt: Date.now() };
}
interface PendingAnswer { id: string; resolve: (answer: QuestionAnswer) => void; reject: (error: Error) => void; cleanup: () => void }
function questionTitle(question: AgentQuestion): string {
  return question.multiple && question.options.length > 0 ? '向你确认（可多选）' : '向你确认';
}
function questionText(question: AgentQuestion): string {
  const lines = question.options.map(option => `- ${option.label}${option.description ? `：${option.description}` : ''}`);
  return lines.length === 0 ? question.question : `${question.question}\n\n${lines.join('\n')}`;
}
function markQuestionMessage(thread: PipelineThread, question: AgentQuestion, title: string): void {
  const message = thread.messages.find(item => item.id === question.id);
  if (message) message.title = title;
}
export class AgentInteractionService {
  private readonly waiting = new Map<string, PendingAnswer>();
  private readonly changed: (thread: PipelineThread) => void;
  constructor(changed: (thread: PipelineThread) => void) { this.changed = changed; }
  ask(thread: PipelineThread, input: Record<string, unknown>, signal?: AbortSignal): Promise<QuestionAnswer> {
    if (signal?.aborted) return Promise.reject(new AgentCancelledError('任务已取消'));
    if (this.waiting.has(thread.id)) throw new AgentPluginError(409, '当前会话已有待回答的问题');
    const question = newQuestion(input);
    return new Promise((resolve, reject) => {
      const cleanup = () => { signal?.removeEventListener('abort', abort); this.waiting.delete(thread.id); };
      const abort = () => {
        question.status = 'cancelled';
        markQuestionMessage(thread, question, '向你确认 · 未回答（已取消）');
        cleanup();
        try { this.changed(thread); } finally { reject(new AgentCancelledError('任务已由用户取消')); }
      };
      this.waiting.set(thread.id, { id: question.id, resolve, reject, cleanup });
      thread.question = question;
      // 提问必须立刻作为一条独立消息落地，否则问答要等到用户回答后才出现，位置会跑到助手回复后面。
      thread.messages.push({
        id: question.id,
        role: 'assistant',
        kind: 'question',
        title: questionTitle(question),
        text: questionText(question),
        createdAt: Date.now(),
      });
      thread.updatedAt = Date.now();
      signal?.addEventListener('abort', abort, { once: true });
      try { this.changed(thread); } catch (error) { cleanup(); reject(error); }
      if (signal?.aborted) abort();
    });
  }
  answer(thread: PipelineThread, id: string, raw: Record<string, unknown>): PipelineThread {
    const question = thread.question;
    const pending = this.waiting.get(thread.id);
    if (!question || question.id !== id) throw new AgentPluginError(404, '当前会话中不存在这个问题');
    if (question.status !== 'pending' || !pending || pending.id !== id) throw new AgentPluginError(409, '问题已回答、已取消或因服务重启中断，请查看最新会话');
    const selected = raw.selected ?? [];
    if (!Array.isArray(selected) || selected.some(label => typeof label !== 'string' || !question.options.some(option => option.label === label)) || new Set(selected).size !== selected.length || !question.multiple && selected.length > 1) throw new AgentPluginError(400, '请选择当前问题提供的有效选项');
    if (raw.text !== undefined && typeof raw.text !== 'string') throw new AgentPluginError(400, '补充回答必须是文字');
    const text = (raw.text as string | undefined ?? '').trim();
    if (text.length > 4000 || !selected.length && !text) throw new AgentPluginError(400, '请选择一个选项或填写不超过 4000 字的回答');
    const answer: QuestionAnswer = { selected: selected as string[], text };
    question.status = 'answered'; question.answer = answer; question.answeredAt = Date.now();
    markQuestionMessage(thread, question, '交互问答');
    const summary = [...answer.selected, answer.text].filter(Boolean).join('；');
    thread.messages.push({ id: randomUUID(), role: 'user', kind: 'text', text: `回答：${summary}`, createdAt: Date.now() });
    thread.updatedAt = Date.now();
    this.changed(thread);
    pending.cleanup();
    pending.resolve(answer);
    return thread;
  }
  cancel(thread: PipelineThread): void {
    const pending = this.waiting.get(thread.id);
    if (!pending) return;
    if (thread.question?.status === 'pending') thread.question.status = 'cancelled';
    if (thread.question) markQuestionMessage(thread, thread.question, '向你确认 · 未回答（已取消）');
    pending.cleanup(); pending.reject(new AgentCancelledError('任务已由用户取消'));
  }
  updatePlan(thread: PipelineThread, input: Record<string, unknown>): AgentPlan {
    if (!Array.isArray(input.steps) || input.steps.length < 1 || input.steps.length > 12) throw new AgentPluginError(400, '计划需包含 1～12 个步骤');
    const steps: AgentPlan['steps'] = input.steps.map(raw => {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new AgentPluginError(400, '计划步骤格式不正确');
      const item = raw as Record<string, unknown>;
      if (!['pending', 'in_progress', 'completed'].includes(String(item.status))) throw new AgentPluginError(400, '计划步骤状态无效');
      return { step: cleanText(item.step, '步骤', 200), status: item.status as AgentPlan['steps'][number]['status'] };
    });
    if (steps.filter(step => step.status === 'in_progress').length > 1) throw new AgentPluginError(400, '同时只能有一个进行中的步骤');
    const explanation = input.explanation === undefined || input.explanation === '' ? '' : cleanText(input.explanation, '计划说明', 1000);
    const plan = { steps, explanation, updatedAt: Date.now() };
    thread.agentPlan = plan; thread.updatedAt = Date.now(); this.changed(thread);
    return plan;
  }
}
