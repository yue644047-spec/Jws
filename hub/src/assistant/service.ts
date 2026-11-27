import { createHash, randomBytes } from 'node:crypto';
import type { Item } from '../store.ts';
import { Store } from '../store.ts';
import { AssistantStateStore } from './state.ts';
import { inferModelTasks, inferTasks } from './infer.ts';
import { prepareContext } from './context.ts';
import { dayKey, displayTime, localEpoch, nextMorning } from './time.ts';
import type { Activity, AssistantOptions, AssistantState, Task, TaskCandidate } from './types.ts';

export class AssistantError extends Error {
  status: number;
  constructor(message: string, status = 400) { super(message); this.status = status; }
}
export function recordActivity(state: AssistantState, task: Task | null, type: string, text: string, at: number): void {
  const event: Activity = { id: randomBytes(8).toString('hex'), taskId: task?.id ?? null, type, text, at };
  state.activity.push(event);
  if (task) task.history.push(event);
}
const taskKey = (task: TaskCandidate | Task) => JSON.stringify([task.kind, task.title.replace(/\s+/g, ''), task.person, task.project, task.dueAt]);
export class AssistantService {
  readonly state: AssistantStateStore;
  readonly options: AssistantOptions;
  private sources: Store;
  private clock: () => number;
  private lastBriefText = '';
  lastError = '';
  constructor(sources: Store, options: AssistantOptions, clock: () => number = Date.now) {
    this.sources = sources; this.options = options; this.clock = clock;
    this.state = new AssistantStateStore(sources.dataDir, options.timeZone);
  }
  ingest(item: Item, phase: 'rules' | 'model' = 'rules'): void {
    const marker = phase + ':' + item.id;
    if (this.state.hasProcessed(marker)) return;
    const before = this.state.read();
    const now = this.clock();
    const existingSourceTask = before.tasks.some(task => task.evidence.some(source => source.itemId === item.id));
    const candidates = phase === 'rules' ? inferTasks(item, this.options, now) :
      existingSourceTask ? [] : inferModelTasks(item, this.options);
    const allItems = this.sources.list(Number.MAX_SAFE_INTEGER).items;
    this.state.change(next => {
      next.processed.push(marker);
      for (const candidate of candidates) {
        let task = next.tasks.find(existing => taskKey(existing) === taskKey(candidate));
        if (task) {
          if (!task.evidence.some(source => source.itemId === item.id)) {
            task.evidence.push({ itemId: item.id, quote: candidate.quote, createdAt: item.createdAt });
            task.updatedAt = now; task.revision++;
            recordActivity(next, task, 'source-linked', '关联了新的来源，保留已有完成与提醒状态', now);
          }
          continue;
        }
        task = { ...candidate, id: createHash('sha256').update(item.id + ':' + taskKey(candidate)).digest('hex').slice(0, 24),
          evidence: [{ itemId: item.id, quote: candidate.quote, createdAt: item.createdAt }],
          createdAt: now, updatedAt: now, revision: 1, completedAt: null, lastRemindedAt: null, reminderCount: 0,
          preparation: null, history: [] };
        delete (task as Task & { quote?: string }).quote;
        task.preparation = prepareContext(task, allItems, now, this.options.timeZone);
        next.tasks.push(task);
        recordActivity(next, task, 'created', candidate.status === 'review' ? '从来源中提出一件待确认的事' : '从来源中记下了一件需要推进的事', now);
        recordActivity(next, task, 'prepared', '已整理相关记录和草稿，尚未对外发送', now);
      }
      if (phase === 'rules' && !item.signals?.sensitive) {
        const content = [item.title, item.text, item.ai?.summary].join('\n');
        for (const task of next.tasks) {
          if (!['open', 'waiting', 'review'].includes(task.status) || task.evidence.some(source => source.itemId === item.id) ||
              ![task.person, task.project].some(name => name && content.includes(name))) continue;
          const prepared = prepareContext(task, allItems, now, this.options.timeZone);
          if (!prepared.materials.some(material => material.itemId === item.id) || task.preparation?.materials.some(material => material.itemId === item.id)) continue;
          if (task.preparation?.editedAt) { prepared.draft = task.preparation.draft; prepared.editedAt = task.preparation.editedAt; prepared.notice = task.preparation.notice; }
          task.preparation = prepared; task.updatedAt = now; task.revision++;
          recordActivity(next, task, 'context-added', '新收到一条相关记录，已补进准备材料', now);
        }
      }
    });
    this.lastError = '';
  }
  reconcile(): void {
    for (const item of this.sources.list(Number.MAX_SAFE_INTEGER).items.slice().reverse()) {
      try { this.ingest(item); if (item.ai) this.ingest(item, 'model'); }
      catch { this.lastError = '部分来源尚未进入任务清单，原始记录已保留，将重试'; break; }
    }
  }
  get(id: string): Task {
    const task = this.state.read().tasks.find(value => value.id === id);
    if (!task) throw new AssistantError('任务不存在', 404);
    return task;
  }
  list(filter: { status?: string; q?: string } = {}): Task[] {
    const query = (filter.q ?? '').trim().toLowerCase();
    return this.state.read().tasks.filter(task => (!filter.status || task.status === filter.status) &&
      (!query || [task.title, task.person, task.project, ...task.evidence.map(source => source.quote)].join(' ').toLowerCase().includes(query)))
      .sort((a, b) => (a.status === 'done' || a.status === 'cancelled' ? 1 : 0) - (b.status === 'done' || b.status === 'cancelled' ? 1 : 0) ||
        (a.dueAt ?? Number.MAX_SAFE_INTEGER) - (b.dueAt ?? Number.MAX_SAFE_INTEGER) || b.updatedAt - a.updatedAt);
  }
  act(id: string, input: unknown): Task {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new AssistantError('操作需为 JSON 对象');
    const value = input as Record<string, unknown>;
    const actions = ['done', 'reopen', 'confirm', 'cancel', 'wait', 'snooze', 'reschedule', 'prepare', 'save-draft'];
    if (typeof value.action !== 'string' || !actions.includes(value.action)) throw new AssistantError('不支持的任务操作');
    if (!Number.isSafeInteger(value.revision)) throw new AssistantError('请提供当前任务版本，刷新后重试');
    const now = this.clock();
    if (value.action === 'save-draft' && (typeof value.draft !== 'string' || !value.draft.trim() || value.draft.length > 10000 || value.draft.includes('\0'))) throw new AssistantError('草稿需为 1–10000 个字符');
    let reminderAt: number | null = null;
    if (value.action === 'snooze') {
      if (typeof value.remindAt !== 'number' || !Number.isSafeInteger(value.remindAt) || value.remindAt <= now || value.remindAt > now + 365 * 86400000) throw new AssistantError('延后时间需在未来一年内');
      reminderAt = value.remindAt;
    }
    let newDue: number | null = null;
    if (value.action === 'reschedule') {
      if (typeof value.localDue !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value.localDue)) throw new AssistantError('请填写有效的日期和时间');
      const parts = value.localDue.match(/\d+/g)!.map(Number);
      try { newDue = localEpoch({ year: parts[0], month: parts[1], day: parts[2], hour: parts[3], minute: parts[4] }, this.options.timeZone); }
      catch { throw new AssistantError('该日期或时间不存在'); }
      if (newDue < now - 365 * 86400000 || newDue > now + 5 * 366 * 86400000) throw new AssistantError('日期超出可安排范围');
    }
    this.state.change(next => {
      const task = next.tasks.find(value => value.id === id);
      if (!task) throw new AssistantError('任务不存在', 404);
      if (task.revision !== value.revision) throw new AssistantError('任务已发生变化，请刷新后再操作', 409);
      if (['done', 'cancelled'].includes(task.status) && !['reopen', 'prepare', 'save-draft'].includes(String(value.action))) throw new AssistantError('已结束的任务请先重新打开', 409);
      if (value.action === 'done') { task.status = 'done'; task.completedAt = now; task.remindAt = null; }
      if (value.action === 'cancel') { task.status = 'cancelled'; task.remindAt = null; }
      if (value.action === 'confirm' || value.action === 'reopen') {
        task.status = 'open'; task.completedAt = null;
        if (task.dueAt !== null) task.remindAt = Math.max(now, task.dueAt - 30 * 60000);
      }
      if (value.action === 'wait') { task.status = 'waiting'; if (task.remindAt === null) task.remindAt = nextMorning(now, this.options.timeZone); }
      if (value.action === 'snooze') {
        if (task.status === 'review') throw new AssistantError('请先确认这件事再安排提醒');
        task.remindAt = reminderAt;
      }
      if (value.action === 'reschedule') {
        task.dueAt = newDue; task.duePrecision = 'minute'; task.remindAt = Math.max(now, newDue! - 30 * 60000);
        const previous = task.preparation;
        task.preparation = prepareContext(task, this.sources.list(Number.MAX_SAFE_INTEGER).items, now, this.options.timeZone);
        if (previous?.editedAt) {
          task.preparation.draft = previous.draft; task.preparation.editedAt = previous.editedAt;
          task.preparation.notice = '截止时间已修改，请核对草稿中的时间后再使用。';
        }
      }
      if (value.action === 'prepare') task.preparation = prepareContext(task, this.sources.list(Number.MAX_SAFE_INTEGER).items, now, this.options.timeZone);
      if (value.action === 'save-draft') {
        task.preparation ??= prepareContext(task, this.sources.list(Number.MAX_SAFE_INTEGER).items, now, this.options.timeZone);
        task.preparation.draft = String(value.draft).trim(); task.preparation.editedAt = now;
        delete task.preparation.notice;
      }
      task.updatedAt = now; task.revision++;
      const labels: Record<string, string> = { done: '用户标记完成', reopen: '重新打开，继续跟踪', confirm: '用户确认接下这件事', cancel: '用户取消了这件事',
        wait: '记录为等待对方，后续继续跟踪', snooze: '用户延后了下一次提醒', reschedule: '用户修改了截止时间', prepare: '更新了相关记录和草稿，尚未对外发送',
        'save-draft': '保存了用户修改的草稿，尚未对外发送' };
      recordActivity(next, task, String(value.action), labels[String(value.action)], now);
    });
    return this.get(id);
  }
  overview(now = this.clock()) {
    const tasks = this.list();
    const active = tasks.filter(task => task.status === 'open' || task.status === 'waiting');
    const today = dayKey(now, this.options.timeZone);
    const dueToday = active.filter(task => task.dueAt !== null && dayKey(task.dueAt, this.options.timeZone) === today);
    const overdue = active.filter(task => task.dueAt !== null && task.dueAt < now);
    const review = tasks.filter(task => task.status === 'review');
    const completed = tasks.filter(task => task.status === 'done' && task.completedAt !== null && dayKey(task.completedAt, this.options.timeZone) === today);
    const focus = [...new Map([...overdue, ...dueToday, ...active].map(task => [task.id, task])).values()].slice(0, 5);
    const state = this.state.read();
    return { now, day: today, timeZone: this.options.timeZone,
      summary: { open: active.length, dueToday: dueToday.length, overdue: overdue.length, review: review.length, completedToday: completed.length },
      focus, activity: state.activity.slice(-30).reverse(), reminders: state.reminders.slice(-20).reverse(),
      reminderBudget: { used: state.reminders.filter(reminder => reminder.day === today).length, limit: this.options.dailyReminderLimit },
      briefing: active.length ? `当前有 ${active.length} 件事在跟踪，${dueToday.length} 件今天到期，${overdue.length} 件已过期。` : '当前没有待推进的事。收到明确承诺、待办或取件信息后，我会记下并跟踪。',
      error: this.lastError || this.state.exportError };
  }
  memories() {
    const tasks = this.list();
    const group = (field: 'person' | 'project') => [...new Set(tasks.map(task => task[field]).filter(Boolean))].map(name => {
      const related = tasks.filter(task => task[field] === name);
      return { name, tasks: related.length, open: related.filter(task => ['open', 'waiting', 'review'].includes(task.status)).length,
        evidenceIds: [...new Set(related.flatMap(task => task.evidence.map(source => source.itemId)))],
        latestAt: Math.max(...related.map(task => task.updatedAt)) };
    });
    return { people: group('person'), projects: group('project') };
  }
  exportBrief(now = this.clock()): void {
    const overview = this.overview(now);
    const text = [`# ${overview.day} 今日简报`, '', overview.briefing, '', '## 需要推进',
      ...overview.focus.map(task => `- [ ] ${task.title}${task.person ? ' · ' + task.person : ''}${task.dueAt ? ' · ' + displayTime(task.dueAt, this.options.timeZone) : ' · 时间待安排'}`),
      '', '## 需要确认', ...this.list({ status: 'review' }).map(task => '- ' + task.title), '',
      '## 今天完成', ...this.list({ status: 'done' }).filter(task => task.completedAt && dayKey(task.completedAt, this.options.timeZone) === overview.day).map(task => '- [x] ' + task.title), ''];
    const rendered = text.join('\n');
    if (rendered !== this.lastBriefText) { this.state.writeBrief(rendered); this.lastBriefText = rendered; }
    if (this.state.read().brief?.day !== overview.day) this.state.change(next => { next.brief = { day: overview.day, generatedAt: now }; });
  }
}
