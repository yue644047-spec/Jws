import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWrite } from '../atomic.ts';
import type { AssistantState, Task } from './types.ts';
import { displayTime } from './time.ts';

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
      '判断依据：' + line(task.reason), '', '## 来源',
      ...task.evidence.flatMap(source => ['条目：' + source.itemId, '> ' + source.quote.replace(/\n/g, '\n> '), '']),
      ...(task.preparation ? ['## 已准备的草稿（尚未发送）', '', task.preparation.draft, '', '## 建议下一步',
        ...task.preparation.nextSteps.map(step => '- ' + line(step)), '', '## 相关记录',
        ...task.preparation.materials.map(material => '- ' + line(material.title) + '（' + material.itemId + '）：' + line(material.reason))] : []),
      '', '## 过程记录', ...task.history.map(event => '- ' + displayTime(event.at, this.timeZone) + ' ' + line(event.text)), ''];
    atomicWrite(join(this.root, 'tasks', task.id + '.md'), text.join('\n'));
  }
}
