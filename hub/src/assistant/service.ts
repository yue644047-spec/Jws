import { createHash, randomBytes } from 'node:crypto';
import type { Item } from '../store.ts';
import { Store } from '../store.ts';
import { AssistantStateStore } from './state.ts';
import { inferModelTasks, inferTasks } from './infer.ts';
import { prepareContext } from './context.ts';
import { dayKey, displayTime, localEpoch, nextMorning } from './time.ts';
import { nextOccurrence, parseRecurrence, recurrenceLabel } from './recurrence.ts';
import type { KnowledgeBrainService } from '../brain/service.ts';
import type { Activity, AssistantOptions, AssistantState, RecurrenceRule, RecurrenceSeries, Task, TaskCandidate, TaskView } from './types.ts';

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
  /** Create one reminder per trimmed title and time; retries return its durable current state. */
  create(input: unknown): TaskView {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new AssistantError('提醒内容需为 JSON 对象');
    const value = input as Record<string, unknown>;
    const now = this.clock();
    if (typeof value.title !== 'string' || !value.title.trim() || value.title.length > 200 || value.title.includes('\0')) throw new AssistantError('提醒内容需为 1–200 个字符');
    if (typeof value.dueAt !== 'number' || !Number.isSafeInteger(value.dueAt) || value.dueAt <= 0) throw new AssistantError('提醒时间需在未来五年内');
    for (const key of ['person', 'project']) if (value[key] !== undefined && (typeof value[key] !== 'string' || value[key].length > 200 || value[key].includes('\0'))) throw new AssistantError('人物或项目名称无效');
    if (value.clientId !== undefined && (typeof value.clientId !== 'string' || !value.clientId.trim() || value.clientId.length > 200 || value.clientId.includes('\0'))) throw new AssistantError('指令标识无效');
    // 时间精度与提醒时刻可由调用方指定（统一指令会传入解析结果）；缺省保持既有 /api/tasks 行为。
    if (value.duePrecision !== undefined && value.duePrecision !== 'minute' && value.duePrecision !== 'day') throw new AssistantError('时间精度无效');
    if (value.remindAt !== undefined && (typeof value.remindAt !== 'number' || !Number.isSafeInteger(value.remindAt) || value.remindAt <= 0)) throw new AssistantError('提醒时刻无效');
    const duePrecision: 'minute' | 'day' = value.duePrecision === 'day' ? 'day' : 'minute';
    const remindAt = typeof value.remindAt === 'number' ? value.remindAt : value.dueAt;
    let recurrence: RecurrenceRule | null;
    try { recurrence = parseRecurrence(value.recurrence); }
    catch (error) { throw new AssistantError((error as Error).message); }
    if (recurrence && (remindAt > value.dueAt || value.dueAt - remindAt > 31 * 86400000)) throw new AssistantError('周期提醒需在截止前 31 天以内');
    const title = value.title.trim();
    // 调用方提供稳定指令标识时以它为准：同一指令重试必须命中同一事项，不能重复创建。
    const commandKey = typeof value.clientId === 'string' && value.clientId.trim() ? value.clientId.trim() : null;
    const id = commandKey
      ? createHash('sha256').update(JSON.stringify(['command', commandKey])).digest('hex').slice(0, 24)
      : createHash('sha256').update(JSON.stringify(recurrence ? ['recurring-reminder', title, value.dueAt, recurrence.frequency, recurrence.interval] : ['reminder', title, value.dueAt])).digest('hex').slice(0, 24);
    // 稳定指令标识命中即返回原事项：跨天重试时不得因新时钟重新计算相对日期而重复创建。
    // 先查持久化的指令绑定，再查按标识派生的事项 id，两者任一命中都视为同一指令。
    if (commandKey) {
      const boundId = this.state.bindingFor(commandKey);
      if (boundId) {
        const bound = this.state.read().tasks.find(task => task.id === boundId);
        if (bound) return this.get(bound.id);
      }
    }
    const byStableId = this.state.read().tasks.find(task => task.id === id);
    if (byStableId) {
      if (commandKey) this.bindCommand(commandKey, byStableId.id);
      return this.get(byStableId.id);
    }
    if (value.dueAt <= now || value.dueAt > now + 5 * 366 * 86400000) throw new AssistantError('提醒时间需在未来五年内');
    const snapshot = this.state.read();
    const existing = snapshot.tasks.find(task => {
      if (task.kind !== 'todo' || task.title !== title || task.dueAt !== value.dueAt) return false;
      if (!recurrence) return !task.recurrence;
      const series = snapshot.series?.find(series => series.id === task.recurrence?.seriesId);
      return series?.frequency === recurrence.frequency && series.interval === recurrence.interval && series.anchorAt === value.dueAt;
    });
    if (existing) {
      // 已有同标题同时间的事项时，把本次指令标识绑定到它，避免跨天重试再建一条重复事项。
      if (commandKey) this.bindCommand(commandKey, existing.id);
      return this.get(existing.id);
    }
    const source = this.sources.receive({ kind: 'text', source: 'workbench', device: 'workbench-reminders', clientId: id,
      title, text: title + '\n提醒时间：' + new Date(value.dueAt).toISOString() });
    const sourceItem = this.sources.get(source.ack.id)!;
    this.sources.update(sourceItem.id, { status: 'done', error: null, ai: {
      category: '待办', title, summary: '提醒时间：' + displayTime(value.dueAt, this.options.timeZone), tags: ['提醒'], actions: [],
    } });
    const task: Task = {
      id, title, kind: 'todo', status: 'open',
      person: typeof value.person === 'string' ? value.person.trim() || null : null,
      project: typeof value.project === 'string' ? value.project.trim() || null : null,
      dueAt: value.dueAt, duePrecision, remindAt,
      reason: '用户明确交办的提醒', evidence: [{ itemId: source.ack.id, quote: title, createdAt: sourceItem.createdAt }],
      createdAt: now, updatedAt: now, revision: 1, completedAt: null, lastRemindedAt: null,
      reminderCount: 0, preparation: null, history: [],
    };
    const series: RecurrenceSeries | null = recurrence ? {
      ...recurrence, id: createHash('sha256').update('series:' + id).digest('hex').slice(0, 24),
      anchorAt: value.dueAt, timeZone: this.options.timeZone, duePrecision, reminderOffsetMs: value.dueAt - remindAt, createdAt: now, stoppedAt: null,
    } : null;
    if (series) task.recurrence = { seriesId: series.id, index: 0 };
    task.preparation = prepareContext(task, this.sources.list(Number.MAX_SAFE_INTEGER).items, now, this.options.timeZone);
    this.state.change(next => {
      next.processed.push('rules:' + source.ack.id, 'model:' + source.ack.id);
      next.tasks.push(task);
      if (series) (next.series ??= []).push(series);
      if (commandKey) {
        next.commandBindings = next.commandBindings ?? {};
        next.commandBindings[commandKey] = task.id;
      }
      recordActivity(next, task, 'created', '已安排提醒，等待指定时间', now);
      if (series) recordActivity(next, task, 'series-created', '已安排' + recurrenceLabel(series) + '重复；完成或跳过本次后生成下一期', now);
    });
    this.exportBrief(now);
    return this.get(task.id);
  }
  /** 持久化“稳定指令标识 → 事项 id”的绑定，保证跨天重试命中原事项。 */
  private bindCommand(commandKey: string, taskId: string): void {
    if (this.state.bindingFor(commandKey) === taskId) return;
    this.state.change(next => {
      next.commandBindings = next.commandBindings ?? {};
      next.commandBindings[commandKey] = taskId;
    });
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
              ![task.person, task.project, task.followUp?.waitingFor].some(name => name && content.includes(name))) continue;
          const prepared = prepareContext(task, allItems, now, this.options.timeZone);
          if (!prepared.materials.some(material => material.itemId === item.id) || task.preparation?.materials.some(material => material.itemId === item.id)) continue;
          if (task.preparation?.editedAt) { prepared.draft = task.preparation.draft; prepared.editedAt = task.preparation.editedAt; prepared.notice = task.preparation.notice; }
          if (task.preparation?.citations) prepared.citations = task.preparation.citations;
          if (task.preparation?.knowledge) prepared.knowledge = task.preparation.knowledge;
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
  get(id: string): TaskView {
    const state = this.state.read();
    const task = state.tasks.find(value => value.id === id);
    if (!task) throw new AssistantError('任务不存在', 404);
    const series = state.series?.find(value => value.id === task.recurrence?.seriesId);
    return series ? { ...task, recurrenceSeries: series } : task;
  }
  list(filter: { status?: string; q?: string } = {}): TaskView[] {
    const query = (filter.q ?? '').trim().toLowerCase();
    const state = this.state.read();
    return state.tasks.filter(task => (!filter.status || task.status === filter.status) &&
      (!query || [task.title, task.person, task.project, task.followUp?.waitingFor, task.followUp?.waitingOn, ...task.evidence.map(source => source.quote)].join(' ').toLowerCase().includes(query)))
      .sort((a, b) => (a.status === 'done' || a.status === 'cancelled' ? 1 : 0) - (b.status === 'done' || b.status === 'cancelled' ? 1 : 0) ||
        (a.status === 'waiting' ? a.followUp?.nextCheckAt ?? a.remindAt ?? Number.MAX_SAFE_INTEGER : a.dueAt ?? Number.MAX_SAFE_INTEGER) -
        (b.status === 'waiting' ? b.followUp?.nextCheckAt ?? b.remindAt ?? Number.MAX_SAFE_INTEGER : b.dueAt ?? Number.MAX_SAFE_INTEGER) || b.updatedAt - a.updatedAt)
      .map(task => {
        const series = state.series?.find(value => value.id === task.recurrence?.seriesId);
        return series ? { ...task, recurrenceSeries: series } : task;
      });
  }
  act(id: string, input: unknown): TaskView {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new AssistantError('操作需为 JSON 对象');
    const value = input as Record<string, unknown>;
    const actions = ['done', 'reopen', 'confirm', 'cancel', 'skip', 'stop-series', 'wait', 'snooze', 'reschedule', 'prepare', 'save-draft'];
    if (typeof value.action !== 'string' || !actions.includes(value.action)) throw new AssistantError('不支持的任务操作');
    if (!Number.isSafeInteger(value.revision)) throw new AssistantError('请提供当前任务版本，刷新后重试');
    const now = this.clock();
    if (value.action === 'wait') {
      for (const key of ['waitingFor', 'waitingOn']) if (value[key] !== undefined &&
        (typeof value[key] !== 'string' || !value[key].trim() || value[key].length > 200 || value[key].includes('\0'))) throw new AssistantError('等待对象和内容需为 1–200 个字符');
      if (value.nextCheckAt !== undefined && (typeof value.nextCheckAt !== 'number' || !Number.isSafeInteger(value.nextCheckAt) ||
        value.nextCheckAt <= now || value.nextCheckAt > now + 365 * 86400000)) throw new AssistantError('下次跟进时间需在未来一年内');
    }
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
      if (['done', 'cancelled'].includes(task.status) && !['reopen', 'prepare', 'save-draft', 'stop-series'].includes(String(value.action))) throw new AssistantError('已结束的任务请先重新打开', 409);
      const series = next.series?.find(series => series.id === task.recurrence?.seriesId);
      if (['skip', 'stop-series'].includes(String(value.action)) && !series) throw new AssistantError('此操作仅适用于周期事项');
      if (value.action === 'done' || value.action === 'cancel' || value.action === 'skip') {
        task.status = value.action === 'done' ? 'done' : 'cancelled'; task.completedAt = value.action === 'done' ? now : null; task.remindAt = null;
        if (task.followUp) task.followUp.nextCheckAt = null;
        if (series && series.stoppedAt === null) this.advanceSeries(next, task, series, now);
      }
      if (value.action === 'stop-series') {
        series!.stoppedAt ??= now;
        for (const member of next.tasks) if (member.id !== task.id && member.recurrence?.seriesId === series!.id) {
          member.revision++; member.updatedAt = now;
          recordActivity(next, member, 'series-stopped', '已停止以后重复；尚未结束的本次事项继续保留', now);
        }
      }
      if (value.action === 'confirm' || value.action === 'reopen') {
        if (series && next.tasks.some(other => other.id !== task.id && other.recurrence?.seriesId === series.id &&
            (other.recurrence.index > task.recurrence!.index || !['done', 'cancelled'].includes(other.status)))) throw new AssistantError('后续周期已生成，请处理最新一期事项', 409);
        task.status = 'open'; task.completedAt = null;
        if (task.followUp) task.followUp.nextCheckAt = null;
        if (task.dueAt !== null) task.remindAt = Math.max(now, task.dueAt - 30 * 60000);
      }
      if (value.action === 'wait') {
        if (task.status === 'review') throw new AssistantError('请先确认这件事再安排跟进');
        const nextCheckAt = typeof value.nextCheckAt === 'number' ? value.nextCheckAt : nextMorning(now, this.options.timeZone);
        task.status = 'waiting'; task.remindAt = nextCheckAt;
        task.followUp = { waitingFor: typeof value.waitingFor === 'string' ? value.waitingFor.trim() : task.followUp?.waitingFor ?? task.person ?? '对方',
          waitingOn: typeof value.waitingOn === 'string' ? value.waitingOn.trim() : task.followUp?.waitingOn ?? task.title, nextCheckAt };
      }
      if (value.action === 'snooze') {
        if (task.status === 'review') throw new AssistantError('请先确认这件事再安排提醒');
        task.remindAt = reminderAt;
        if (task.status === 'waiting' && task.followUp) task.followUp.nextCheckAt = reminderAt;
      }
      if (value.action === 'reschedule') {
        task.dueAt = newDue; task.duePrecision = 'minute';
        if (task.status !== 'waiting') task.remindAt = Math.max(now, newDue! - 30 * 60000);
        const previous = task.preparation;
        task.preparation = prepareContext(task, this.sources.list(Number.MAX_SAFE_INTEGER).items, now, this.options.timeZone);
        if (previous?.citations) task.preparation.citations = previous.citations;
        if (previous?.knowledge) task.preparation.knowledge = previous.knowledge;
        if (previous?.editedAt) {
          task.preparation.draft = previous.draft; task.preparation.editedAt = previous.editedAt;
          task.preparation.notice = '截止时间已修改，请核对草稿中的时间后再使用。';
        }
      }
      if (value.action === 'prepare') {
        const previous = task.preparation;
        task.preparation = prepareContext(task, this.sources.list(Number.MAX_SAFE_INTEGER).items, now, this.options.timeZone);
        if (previous?.editedAt) {
          task.preparation.draft = previous.draft; task.preparation.editedAt = previous.editedAt; task.preparation.notice = previous.notice;
        }
        if (previous?.citations) task.preparation.citations = previous.citations;
        if (previous?.knowledge) task.preparation.knowledge = previous.knowledge;
      }
      if (value.action === 'save-draft') {
        task.preparation ??= prepareContext(task, this.sources.list(Number.MAX_SAFE_INTEGER).items, now, this.options.timeZone);
        task.preparation.draft = String(value.draft).trim(); task.preparation.editedAt = now;
        delete task.preparation.notice;
      }
      task.updatedAt = now; task.revision++;
      const labels: Record<string, string> = { done: '用户标记完成', reopen: '重新打开，继续跟踪', confirm: '用户确认接下这件事', cancel: '用户取消了这件事',
        skip: '用户跳过本次，保留以后重复', 'stop-series': '用户停止以后重复；本次事项仍可继续处理',
        wait: `等待${task.followUp?.waitingFor}：${task.followUp?.waitingOn}；下次跟进 ${task.remindAt ? displayTime(task.remindAt, this.options.timeZone) : ''}`,
        snooze: '用户延后了下一次提醒', reschedule: '用户修改了截止时间' + (series ? '（仅本次，以后仍按原周期）' : ''), prepare: '更新了相关记录和草稿，尚未对外发送',
        'save-draft': '保存了用户修改的草稿，尚未对外发送' };
      recordActivity(next, task, String(value.action), labels[String(value.action)], now);
    });
    return this.get(id);
  }
  async prepareWithKnowledge(id: string, input: unknown, brain: Pick<KnowledgeBrainService, 'recall'>): Promise<TaskView> {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new AssistantError('操作需为 JSON 对象');
    const value = input as Record<string, unknown>;
    if (value.action !== 'prepare' || !Number.isSafeInteger(value.revision)) throw new AssistantError('请提供准备操作和当前任务版本');
    const task = this.get(id);
    if (task.revision !== value.revision) throw new AssistantError('任务已发生变化，请刷新后再操作', 409);
    const now = this.clock();
    const prepared = prepareContext(task, this.sources.list(Number.MAX_SAFE_INTEGER).items, now, this.options.timeZone);
    try {
      const recall = await brain.recall({
        query: [task.title, task.person, task.project, task.followUp?.waitingFor, task.followUp?.waitingOn].filter(Boolean).join(' '),
        domainId: 'ops', ...(task.project ? { projectId: task.project } : {}), graphHops: 1, limitPerLayer: 3, tokenBudget: 1800,
      });
      prepared.citations = [...recall.project, ...recall.domain, ...recall.global]
        .filter(hit => !hit.entry.sourceRefs.some(ref => ref.sourceType === 'assistant' && ref.path.replace(/\\/g, '/').endsWith('/' + task.id + '.md')))
        .flatMap(hit => hit.citation ? [hit.citation] : []).slice(0, 8);
      prepared.knowledge = { state: 'ready', message: prepared.citations.length
        ? `已准备 ${prepared.citations.length} 条知识引用；${recall.retrieval?.mode === 'semantic' ? '使用向量与词语检索' : '使用本地检索'}`
        : '当前范围没有匹配的知识资料；可先在知识页导入相关记录', preparedAt: now };
    } catch {
      prepared.citations = structuredClone(task.preparation?.citations ?? []);
      prepared.knowledge = { state: 'unavailable', message: '知识库暂不可用；本次只刷新采集记录，保留上次知识引用', preparedAt: now };
    }
    if (task.preparation?.editedAt) {
      prepared.draft = task.preparation.draft; prepared.editedAt = task.preparation.editedAt; prepared.notice = task.preparation.notice;
    }
    this.state.change(state => {
      const current = state.tasks.find(value => value.id === id);
      if (!current) throw new AssistantError('任务不存在', 404);
      if (current.revision !== task.revision) throw new AssistantError('整理期间事项已变化，请刷新后重试；已保留你的修改', 409);
      current.preparation = prepared; current.updatedAt = now; current.revision++;
      recordActivity(state, current, 'prepared', prepared.knowledge!.state === 'ready' ? '已更新采集记录与带来源的知识引用，人工草稿保留' : prepared.knowledge!.message, now);
    });
    return this.get(id);
  }
  private advanceSeries(state: AssistantState, previous: Task, series: RecurrenceSeries, now: number): void {
    let occurrence: ReturnType<typeof nextOccurrence>;
    try { occurrence = nextOccurrence(series, previous.recurrence!.index, now); }
    catch (error) { throw new AssistantError((error as Error).message); }
    const id = createHash('sha256').update(series.id + ':' + occurrence.index).digest('hex').slice(0, 24);
    if (state.tasks.some(task => task.id === id || (task.recurrence?.seriesId === series.id && !['done', 'cancelled'].includes(task.status)))) return;
    const task: Task = {
      id, title: previous.title, kind: previous.kind, status: 'open', person: previous.person, project: previous.project,
      dueAt: occurrence.dueAt, duePrecision: series.duePrecision, remindAt: Math.max(now, occurrence.dueAt - series.reminderOffsetMs),
      reason: '用户安排的周期事项（' + recurrenceLabel(series) + '）', evidence: structuredClone(previous.evidence),
      createdAt: now, updatedAt: now, revision: 1, completedAt: null, lastRemindedAt: null, reminderCount: 0, preparation: null, history: [],
      recurrence: { seriesId: series.id, index: occurrence.index },
    };
    task.preparation = prepareContext(task, this.sources.list(Number.MAX_SAFE_INTEGER).items, now, series.timeZone);
    state.tasks.push(task);
    recordActivity(state, task, 'series-next', '已生成下一期' + (previous.dueAt ? '；上期时间：' + displayTime(previous.dueAt, series.timeZone) : '') + (occurrence.skipped ? `；跨过 ${occurrence.skipped} 个过期或不存在的周期，未标记为完成` : ''), now);
  }
  overview(now = this.clock()) {
    const tasks = this.list();
    const active = tasks.filter(task => task.status === 'open' || task.status === 'waiting');
    const today = dayKey(now, this.options.timeZone);
    const dueToday = active.filter(task => task.dueAt !== null && dayKey(task.dueAt, this.options.timeZone) === today);
    const overdue = active.filter(task => task.dueAt !== null && task.dueAt < now);
    const review = tasks.filter(task => task.status === 'review');
    const waiting = active.filter(task => task.status === 'waiting');
    const followUpsToday = waiting.filter(task => task.remindAt !== null && dayKey(task.remindAt, this.options.timeZone) === today);
    const completed = tasks.filter(task => task.status === 'done' && task.completedAt !== null && dayKey(task.completedAt, this.options.timeZone) === today);
    const focus = [...new Map([...followUpsToday, ...overdue, ...dueToday, ...active].map(task => [task.id, task])).values()].slice(0, 5);
    const state = this.state.read();
    return { now, day: today, timeZone: this.options.timeZone,
      summary: { open: active.length, dueToday: dueToday.length, overdue: overdue.length, review: review.length, completedToday: completed.length,
        waiting: waiting.length, followUpsToday: followUpsToday.length },
      focus, activity: state.activity.slice(-30).reverse(), reminders: state.reminders.slice(-20).reverse(),
      reminderBudget: { used: state.reminders.filter(reminder => reminder.day === today).length, limit: this.options.dailyReminderLimit },
      briefing: active.length ? `当前有 ${active.length} 件事在跟踪，${dueToday.length} 件今天到期，${overdue.length} 件已过期；${waiting.length} 件等待对方，${followUpsToday.length} 件今天需跟进。` : '当前没有待推进的事。收到明确承诺、待办或取件信息后，我会记下并跟踪。',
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
      ...overview.focus.map(task => `- [ ] ${task.title}${task.person ? ' · ' + task.person : ''}${task.dueAt ? ' · ' + displayTime(task.dueAt, this.options.timeZone) : ' · 时间待安排'}${task.status === 'waiting' && task.followUp ? ` · 等待${task.followUp.waitingFor}：${task.followUp.waitingOn} · 跟进 ${task.remindAt ? displayTime(task.remindAt, this.options.timeZone) : '待安排'}` : ''}`),
      '', '## 需要确认', ...this.list({ status: 'review' }).map(task => '- ' + task.title), '',
      '## 今天完成', ...this.list({ status: 'done' }).filter(task => task.completedAt && dayKey(task.completedAt, this.options.timeZone) === overview.day).map(task => '- [x] ' + task.title), ''];
    const rendered = text.join('\n');
    if (rendered !== this.lastBriefText) { this.state.writeBrief(rendered); this.lastBriefText = rendered; }
    if (this.state.read().brief?.day !== overview.day) this.state.change(next => { next.brief = { day: overview.day, generatedAt: now }; });
  }
}
