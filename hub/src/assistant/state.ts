import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWrite } from '../atomic.ts';
import type { AssistantState, Task } from './types.ts';
import { displayTime } from './time.ts';
import { parseRecurrence, recurrenceLabel } from './recurrence.ts';

function validateWorkflows(state: AssistantState): void {
  if (state.series === undefined) state.series = [];
  const invalid = () => { throw new Error('助手跟进或周期状态无效，原文件已保留'); };
  const timestamp = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
  if (!Array.isArray(state.series)) invalid();
  const ids = new Set<string>();
  for (const series of state.series!) {
    if (!series || typeof series !== 'object') invalid();
    const rule = parseRecurrence(series);
    if (!rule || rule.interval !== series.interval || !/^[a-f0-9]{24}$/.test(series.id) || ids.has(series.id) ||
        !timestamp(series.anchorAt) || !timestamp(series.createdAt) || (series.stoppedAt !== null && !timestamp(series.stoppedAt)) ||
        !Number.isSafeInteger(series.reminderOffsetMs) || series.reminderOffsetMs < 0 || series.reminderOffsetMs > 31 * 86400000 ||
        !['minute', 'day'].includes(series.duePrecision) || typeof series.timeZone !== 'string') invalid();
    try { new Intl.DateTimeFormat('en', { timeZone: series.timeZone }).format(series.anchorAt); } catch { invalid(); }
    ids.add(series.id);
  }
  const instances = new Set<string>();
  const active = new Set<string>();
  for (const task of state.tasks) {
    if (task.followUp !== undefined) {
      const follow = task.followUp;
      if (!follow || typeof follow !== 'object' ||
          [follow.waitingFor, follow.waitingOn].some(text => typeof text !== 'string' || !text.trim() || text.length > 200 || text.includes('\0')) ||
          (follow.nextCheckAt !== null && !timestamp(follow.nextCheckAt)) ||
          (task.status === 'waiting' && follow.nextCheckAt !== task.remindAt)) invalid();
    }
    if (task.recurrence !== undefined) {
      const link = task.recurrence;
      if (!link || typeof link !== 'object' || !ids.has(link.seriesId) || !Number.isSafeInteger(link.index) || link.index < 0) invalid();
      const key = link.seriesId + ':' + link.index;
      if (instances.has(key)) invalid();
      instances.add(key);
      if (!['done', 'cancelled'].includes(task.status)) {
        if (active.has(link.seriesId)) invalid();
        active.add(link.seriesId);
      }
    }
  }
}

export class AssistantStateStore {
  private state: AssistantState;
  private root: string;
  private file: string;
  private timeZone: string;
  private processed: Set<string>;
  exportError = '';
  constructor(dataDir: string, timeZone: string) {
    this.timeZone = timeZone;
    this.root = join(dataDir, 'assistant');
    mkdirSync(join(this.root, 'tasks'), { recursive: true });
    this.file = join(this.root, 'state.json');
    this.state = existsSync(this.file) ? JSON.parse(readFileSync(this.file, 'utf8')) :
      { version: 1, tasks: [], activity: [], reminders: [], processed: [], brief: null };
    if (this.state.version !== 1 || !Array.isArray(this.state.tasks) || !Array.isArray(this.state.activity) ||
        !Array.isArray(this.state.reminders) || !Array.isArray(this.state.processed)) throw new Error('助手状态文件无效，原文件已保留');
    if (this.state.commandBindings === undefined) this.state.commandBindings = {};
    if (!this.state.commandBindings || typeof this.state.commandBindings !== 'object' || Array.isArray(this.state.commandBindings)) {
      throw new Error('助手状态文件无效，原文件已保留');
    }
    validateWorkflows(this.state);
    this.processed = new Set(this.state.processed);
    const interrupted = this.state.reminders.some(reminder => reminder.status === 'dispatching');
    if (interrupted) this.change(next => {
      for (const reminder of next.reminders) if (reminder.status === 'dispatching') {
        reminder.status = 'uncertain'; reminder.error = '上次发送期间服务中断，未自动重复提醒';
      }
    });
    this.exportAll();
  }

  read(): AssistantState { return structuredClone(this.state); }
  /** 稳定指令标识已绑定的事项 id；未绑定返回 null。 */
  bindingFor(commandKey: string): string | null {
    return this.state.commandBindings?.[commandKey] ?? null;
  }
  hasProcessed(marker: string): boolean { return this.processed.has(marker); }
  change<T>(update: (state: AssistantState) => T): T {
    const next = structuredClone(this.state);
    const result = update(next);
    next.activity = next.activity.slice(-500);
    atomicWrite(this.file, JSON.stringify(next, null, 2) + '\n');
    const previous = this.state;
    this.state = next;
    this.processed = new Set(next.processed);
    try {
      for (const task of next.tasks) {
        if (!previous.tasks.some(old => old.id === task.id && old.revision === task.revision)) this.exportTask(task);
      }
      this.exportError = '';
    } catch { this.exportError = '任务已保存，但 Markdown 导出暂未完成'; }
    return result;
  }
  writeBrief(text: string): void { atomicWrite(join(this.root, 'today.md'), text); }
  private exportAll(): void {
    try { for (const task of this.state.tasks) this.exportTask(task); }
    catch { this.exportError = '任务已保存，但 Markdown 导出暂未完成'; }
  }
  private exportTask(task: Task): void {
    if (!/^[a-f0-9]{24}$/.test(task.id)) throw new Error('任务标识无效');
    const line = (value: string) => value.replace(/[\r\n]/g, ' ');
    const text = ['---', 'id: ' + task.id, 'status: ' + task.status, 'revision: ' + task.revision,
      'person: ' + JSON.stringify(task.person), 'project: ' + JSON.stringify(task.project),
      'due: ' + (task.dueAt === null ? 'null' : new Date(task.dueAt).toISOString()), '---', '',
      `# ${line(task.title)}`, '', '此文件由助手状态导出；在工作台完成、改期或取消任务。', '',
      `- [${task.status === 'done' ? 'x' : ' '}] ${line(task.title)}`,
      '判断依据：' + line(task.reason),
      ...(task.followUp ? ['等待对象：' + line(task.followUp.waitingFor), '等待内容：' + line(task.followUp.waitingOn),
        '下次跟进：' + (task.followUp.nextCheckAt === null ? '已停止' : new Date(task.followUp.nextCheckAt).toISOString())] : []),
      ...(task.recurrence ? (() => {
        const series = this.state.series?.find(value => value.id === task.recurrence!.seriesId);
        return series ? ['周期：' + recurrenceLabel(series) + '（' + series.timeZone + '），第 ' + (task.recurrence!.index + 1) + ' 期',
          '以后重复：' + (series.stoppedAt === null ? '继续' : '已停止')] : [];
      })() : []), '', '## 来源',
      ...task.evidence.flatMap(source => ['条目：' + source.itemId, '> ' + source.quote.replace(/\n/g, '\n> '), '']),
      ...(task.preparation ? ['## 已准备的草稿（尚未发送）', '', task.preparation.draft, '', '## 建议下一步',
        ...task.preparation.nextSteps.map(step => '- ' + line(step)), '', '## 相关记录',
        ...task.preparation.materials.map(material => '- ' + line(material.title) + '（' + material.itemId + '）：' + line(material.reason))] : []),
      ...(task.preparation?.citations?.length ? ['', '## 已引用的知识资料',
        ...task.preparation.citations.flatMap(citation => ['### ' + line(citation.title), '范围：' + citation.scopeType + ':' + line(citation.scopeId),
          '> ' + citation.quote.replace(/\n/g, '\n> '), ...citation.sourceRefs.map(ref => '来源：' + line(ref.path)), ''])] : []),
      '', '## 过程记录', ...task.history.map(event => '- ' + displayTime(event.at, this.timeZone) + ' ' + line(event.text)), ''];
    atomicWrite(join(this.root, 'tasks', task.id + '.md'), text.join('\n'));
  }
}
