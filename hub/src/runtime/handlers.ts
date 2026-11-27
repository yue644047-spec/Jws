import type { Item } from '../store.ts';
import type { AssistantOptions, Task as AssistantTask, TaskCandidate } from '../assistant/types.ts';
import { inferTasks } from '../assistant/infer.ts';
import { dayKey, displayTime, parseDeadline } from '../assistant/time.ts';
import { isTerminal } from './store.ts';
import type {
  Finding, Handler, HandlerContext, HandlerResult, Material, RoleId, ScheduleFinding,
  SourceRef, TaskOutput, WorkTask
} from './types.ts';

type SourceView = {
  itemId: string; title: string; text: string; at: number; kind: Item['kind'];
  app: string | null; source: string; coverage: 'full' | 'fragment'; sensitive: boolean;
};
type SearchView = { items: { itemId: string; title: string; excerpt: string; at: number; reason: string }[] };
type MemoryView = { entries: { subject: string; text: string; kind: string; tags: string[]; updatedAt: number }[] };
type TaskView = {
  tasks: { id: string; title: string; kind: string; status: string; person: string | null;
    project: string | null; dueAt: number | null }[];
};

export type HandlerDeps = {
  options: AssistantOptions;
  tasks: () => AssistantTask[];
  timeZone: string;
};

const HOUR = 3_600_000;

function emptyOutput(summary: string): TaskOutput {
  return {
    summary, findings: [], materials: [], schedule: null, artifacts: [], pendingActions: [],
    nextSteps: [], coverage: 'partial', evidence: []
  };
}

function outputOf(task: WorkTask | undefined): TaskOutput | null {
  return task?.output ?? null;
}

function byRole(context: HandlerContext, role: RoleId): WorkTask | undefined {
  return context.depTasks.find(task => task.role === role) ??
    context.children.find(task => task.role === role);
}

function maskQuote(text: string): string {
  return text.replace(/(\d{4,})/g, value => value.slice(0, 2) + '****');
}

/** 交办文本不是采集条目，构造只读视图复用现有抽取规则。 */
function assignmentItem(text: string, now: number): Item {
  return {
    id: 'workbench-assignment', kind: 'text', source: 'workbench', app: null, device: null,
    title: '', text, url: null, image: null, createdAt: now, receivedAt: now,
    hash: '', status: 'done', merged: 0, ai: null, error: null, signals: { sensitive: false }
  };
}

function sourceItem(source: SourceView): Item {
  return {
    id: source.itemId, kind: source.kind, source: source.source, app: source.app, device: null,
    title: source.title, text: source.text, url: null, image: null,
    createdAt: source.at, receivedAt: source.at, hash: '', status: 'done', merged: 0,
    ai: null, error: null, signals: { sensitive: source.sensitive }
  };
}

function toFinding(candidate: TaskCandidate): Finding {
  return {
    title: candidate.title, kind: candidate.kind, person: candidate.person, project: candidate.project,
    dueAt: candidate.dueAt, duePrecision: candidate.duePrecision,
    confidence: candidate.status === 'review' ? 'suggestion' : 'rule',
    quote: candidate.quote
  };
}

function dueText(finding: Finding, timeZone: string): string {
  if (finding.dueAt === null) return '时间待确认';
  const when = displayTime(finding.dueAt, timeZone);
  return finding.duePrecision === 'day' ? when.split(' ')[0] : when;
}

export function createHandlers(deps: HandlerDeps): Record<RoleId, Handler> {
  const { options, timeZone } = deps;

  const orchestrator: Handler = async context => {
    const children = context.children;
    const active = children.filter(child => !isTerminal(child.status));
    if (!children.length) {
      const plan = [
        { role: 'work' as const, title: '识别工作事项', goal: '从交办或来源中确认要做什么、对谁、什么时候' },
        { role: 'memory' as const, title: '检索相关背景', goal: '找到已有来源、共同记忆和关联事项' },
        { role: 'schedule' as const, title: '检查日程与负荷', goal: '发现时间冲突，给出安排与提醒等级' },
        { role: 'execute' as const, title: '准备本地产物', goal: '准备草稿、清单和材料入口；对外动作先登记待确认' }
      ];
      const created: WorkTask[] = [];
      created.push(context.createTask({
        rootId: context.root.id, parentId: context.task.id, role: 'work',
        title: plan[0].title, goal: plan[0].goal,
        inputs: context.root.inputs, origin: { kind: 'agent', ref: context.task.id, by: 'orchestrator' }
      }));
      for (const role of ['memory', 'schedule'] as const) {
        const definition = plan.find(item => item.role === role)!;
        created.push(context.createTask({
          rootId: context.root.id, parentId: context.task.id, role,
          title: definition.title, goal: definition.goal,
          deps: [created[0].id],
          inputs: [{ kind: 'task-output', taskId: created[0].id }],
          origin: { kind: 'agent', ref: context.task.id, by: 'orchestrator' }
        }));
      }
      created.push(context.createTask({
        rootId: context.root.id, parentId: context.task.id, role: 'execute',
        title: plan[3].title, goal: plan[3].goal,
        deps: [created[0].id, created[1].id, created[2].id],
        inputs: [
          { kind: 'task-output', taskId: created[0].id },
          { kind: 'task-output', taskId: created[1].id },
          { kind: 'task-output', taskId: created[2].id }
        ],
        origin: { kind: 'agent', ref: context.task.id, by: 'orchestrator' }
      }));
      return {
        type: 'wait',
        message: '已分派 4 个子任务：工作、记忆、安排、执行',
        checkpoint: { plan: created.map(task => task.id), plannedAt: context.now }
      };
    }
    const waiting = children.filter(child => child.status === 'waiting_confirm');
    const summary = summarize(children, timeZone);
    if (waiting.length) {
      return {
        type: 'confirm',
        output: summary,
        message: '执行准备了待确认的对外动作，确认或拒绝后会继续汇总'
      };
    }
    if (active.length) {
      return { type: 'wait', message: '还有 ' + active.length + ' 个子任务未完成' };
    }
    const failed = children.filter(child => child.status === 'failed' || child.status === 'cancelled');
    if (failed.length) {
      return {
        type: 'fail',
        code: 'partial',
        message: '部分步骤未完成：' + failed.map(child => child.role + '（' + (child.failure?.message ?? child.status) + '）').join('；')
      };
    }
    return { type: 'done', output: summary, message: '协作完成' };
  };

  const work: Handler = async context => {
    const sourceInput = context.task.inputs.find(input => input.kind === 'source');
    const assignment = context.task.inputs.find(input => input.kind === 'assignment');
    const evidence: SourceRef[] = [];
    let coverage: 'full' | 'partial' = 'full';
    let candidates: TaskCandidate[] = [];

    if (sourceInput && sourceInput.kind === 'source') {
      let source: SourceView;
      try {
        source = await context.tools.call<SourceView>('sources.get', { itemId: sourceInput.itemId });
      } catch {
        return { type: 'fail', code: 'source-missing', message: '来源不存在或已被清理，无法确认要跟进什么' };
      }
      if (source.sensitive) {
        return { type: 'done', output: emptyOutput('这条来源是验证码等敏感内容，已留在收集箱，不进入协作。') };
      }
      coverage = source.coverage;
      evidence.push({
        itemId: source.itemId, title: source.title || '来源记录', quote: maskQuote(source.text.slice(0, 800)),
        at: source.at, coverage
      });
      candidates = inferTasks(sourceItem(source), options, context.now);
      if (!candidates.length) {
        return {
          type: 'done',
          output: {
            ...emptyOutput('这条来源里没有识别到明确的承诺、请求、会议或取件，已保留原文。需要我做什么，请直接交办。'),
            coverage, evidence
          }
        };
      }
    } else if (assignment && assignment.kind === 'assignment') {
      const text = assignment.text;
      candidates = inferTasks(assignmentItem(text, context.now), options, context.now);
      if (!candidates.length) {
        const deadline = parseDeadline(text, context.now, timeZone, options.defaultReminderHour);
        candidates = [{
          title: text.replace(/\s+/g, ' ').slice(0, 100), kind: 'todo', status: deadline.ambiguous ? 'review' : 'open',
          person: null, project: null, dueAt: deadline.dueAt, duePrecision: deadline.precision,
          remindAt: deadline.remindAt, quote: text.slice(0, 800),
          reason: '来自工作台交办，按待办处理'
        }];
      }
    } else {
      return { type: 'fail', code: 'bad-input', message: '没有可识别的交办文本或来源' };
    }

    const findings = candidates.slice(0, 3).map(toFinding);
    const parts = findings.map(finding => {
      const who = finding.person ? '，' + finding.person : '';
      const when = finding.dueAt !== null ? '，' + dueText(finding, timeZone) : '';
      const uncertain = finding.confidence === 'suggestion' ? '（待确认）' : '';
      return '「' + finding.title + '」' + who + when + uncertain;
    });
    const summary = (coverage === 'fragment' ? '只采到通知片段；' : '') + '识别到 ' + findings.length + ' 项：' + parts.join('；');
    return {
      type: 'done',
      output: {
        summary, findings, materials: [], schedule: null, artifacts: [], pendingActions: [],
        nextSteps: findings.some(finding => finding.confidence === 'suggestion') ? ['先确认含糊的时间或责任人'] : [],
        coverage, evidence
      }
    };
  };

  const memory: Handler = async context => {
    const workOutput = outputOf(byRole(context, 'work'));
    const findings = workOutput?.findings ?? [];
    const query = [context.root.title, ...findings.map(finding =>
      [finding.title, finding.person, finding.project].filter(Boolean).join(' '))].join(' ').slice(0, 300);
    const materials: Material[] = [];
    let note = '';
    try {
      const search = await context.tools.call<SearchView>('sources.search', { query, limit: 5 });
      for (const row of search.items) {
        materials.push({
          ref: { kind: 'item', id: row.itemId }, title: row.title, excerpt: row.excerpt,
          reason: row.reason, at: row.at
        });
      }
    } catch {
      note = '收集箱检索暂时不可用；';
    }
    try {
      const facts = await context.tools.call<MemoryView>('memory.query', { query, limit: 5 });
      for (const entry of facts.entries) {
        materials.push({
          ref: { kind: 'memory', id: entry.subject }, title: entry.subject, excerpt: entry.text,
          reason: '共同记忆命中：' + (entry.tags.slice(0, 3).join('、') || entry.kind), at: entry.updatedAt
        });
      }
    } catch {
      note += '共同记忆检索暂时不可用；';
    }
    try {
      const existing = await context.tools.call<TaskView>('tasks.list', { query, limit: 5 });
      for (const task of existing.tasks) {
        materials.push({
          ref: { kind: 'task', id: task.id }, title: task.title,
          excerpt: [task.person, task.project, task.dueAt ? '截止 ' + displayTime(task.dueAt, timeZone) : '']
            .filter(Boolean).join(' · '),
          reason: '已跟踪事项：' + task.status, at: context.now
        });
      }
    } catch {
      note += '事项查询暂时不可用；';
    }
    const seen = new Set<string>();
    const unique = materials.filter(material => {
      const key = material.ref.kind + ':' + material.ref.id + ':' + material.title;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }).slice(0, 8);
    const summary = unique.length
      ? '找到 ' + unique.length + ' 条相关记录：' + unique.slice(0, 3).map(value => value.title).join('、')
      : (note || '没有找到相关历史记录，这次按新事项处理。');
    return {
      type: 'done',
      output: {
        ...emptyOutput(summary), materials: unique,
        evidence: workOutput?.evidence ?? [], coverage: workOutput?.coverage ?? 'partial'
      }
    };
  };

  const schedule: Handler = async context => {
    const workOutput = outputOf(byRole(context, 'work'));
    const findings = workOutput?.findings ?? [];
    let existing: TaskView['tasks'] = [];
    try {
      const list = await context.tools.call<TaskView>('tasks.list', { limit: 20 });
      existing = list.tasks;
    } catch {
      // 事项查询失败时仍然给出基于本次交办的安排，明确说明没查到已有安排。
    }
    const today = dayKey(context.now, timeZone);
    const week = dayKey(context.now + 7 * 86_400_000, timeZone);
    const load = { today: 0, week: 0, overdue: 0 };
    for (const task of existing) {
      if (task.dueAt === null) continue;
      const day = dayKey(task.dueAt, timeZone);
      if (task.dueAt < context.now) load.overdue++;
      else if (day === today) load.today++;
      if (day >= today && day <= week) load.week++;
    }
    const conflicts: ScheduleFinding['conflicts'] = [];
    const scheduled = findings.filter(finding => finding.dueAt !== null);
    for (let i = 0; i < scheduled.length; i++) {
      for (let j = i + 1; j < scheduled.length; j++) {
        if (Math.abs(scheduled[i].dueAt! - scheduled[j].dueAt!) <= 2 * HOUR) {
          conflicts.push({ a: scheduled[i].title, b: scheduled[j].title, reason: '两项截止相差不超过两小时' });
        }
      }
      for (const task of existing) {
        if (task.dueAt === null) continue;
        if (Math.abs(task.dueAt - scheduled[i].dueAt!) <= 2 * HOUR) {
          conflicts.push({ a: scheduled[i].title, b: task.title, reason: '与已跟踪事项的截止时间接近' });
        }
      }
    }
    const reminderLevel = scheduled.some(finding => finding.dueAt! - context.now <= 24 * HOUR) ? 'high' : 'normal';
    const suggestion = conflicts.length
      ? '发现 ' + conflicts.length + ' 处时间冲突：' + conflicts.slice(0, 2).map(value => value.a + ' 与 ' + value.b).join('；') +
        '。建议先确认优先级，再把其中一项顺延。'
      : scheduled.length
        ? '没有发现时间冲突，按截止前 30 分钟准备提醒；' + (reminderLevel === 'high' ? '其中一项在 24 小时内到期，优先处理。' : '当前负荷允许按原计划推进。')
        : '还没有明确截止时间，先确认时间再排提醒。';
    const finding: ScheduleFinding = {
      conflicts, load, suggestion, reminderLevel,
      existingTasks: existing.map(task => ({ id: task.id, title: task.title, dueAt: task.dueAt, status: task.status }))
    };
    return {
      type: 'done',
      output: {
        ...emptyOutput('今天 ' + load.today + ' 项、本周 ' + load.week + ' 项、已过期 ' + load.overdue + ' 项。' + suggestion),
        schedule: finding, evidence: workOutput?.evidence ?? [], coverage: workOutput?.coverage ?? 'partial'
      }
    };
  };

  const execute: Handler = async context => {
    const workOutput = outputOf(byRole(context, 'work'));
    const memoryOutput = outputOf(byRole(context, 'memory'));
    const scheduleOutput = outputOf(byRole(context, 'schedule'));
    const finding = workOutput?.findings[0] ?? null;
    if (!finding) {
      return {
        type: 'done',
        output: {
          ...emptyOutput('没有可准备的对象：还没有识别出明确事项。'),
          evidence: workOutput?.evidence ?? [], coverage: 'partial'
        }
      };
    }
    const materials = memoryOutput?.materials ?? [];
    const schedule = scheduleOutput?.schedule ?? null;
    const due = dueText(finding, timeZone);
    const who = finding.person;
    const subject = finding.title.replace(/[。！!]+$/, '');
    const draft = [
      (who ? who + '，' : '') + '关于「' + subject + '」，我这边在核对材料。',
      (finding.dueAt !== null ? '计划在 ' + due + ' 前处理。' : '具体时间还需要和你确认。'),
      materials.length ? '已找到 ' + materials.length + ' 条相关记录，确认无误后再发给你。' : '确认材料和进度后，我再向你更新。'
    ].join('');
    const checklist = [
      '# 执行清单', '',
      '- [ ] 核对材料：' + (materials[0]?.title ?? '补齐这件事需要的资料'),
      '- [ ] 检查内容是否齐全，数字和人名再核一遍',
      finding.dueAt !== null ? '- [ ] 在 ' + due + ' 前完成' : '- [ ] 先确认截止时间',
      schedule?.conflicts.length ? '- [ ] 先处理时间冲突：' + schedule.conflicts[0].a + ' 与 ' + schedule.conflicts[0].b : '- [ ] 按现有安排推进',
      '- [ ] 完成后在工作台标记事项完成'
    ].join('\n');
    const materialText = ['# 相关材料', '', ...(materials.length ? materials.map((material, index) =>
      (index + 1) + '. ' + material.title + '（' + material.ref.kind + ' ' + material.ref.id + '）\n   命中原因：' +
      material.reason + '\n   摘录：' + material.excerpt.slice(0, 200).replace(/\n/g, ' ')) : ['没有找到相关记录。'])].join('\n');

    const artifacts: string[] = [];
    const write = async (name: string, title: string, kind: 'draft' | 'checklist' | 'brief' | 'note', content: string) => {
      const artifact = await context.tools.call<{ id: string }>('artifacts.write', { name, title, kind, content });
      artifacts.push(artifact.id);
      return artifact;
    };
    await write('draft.md', '回复草稿（尚未发送）', 'draft', draft);
    await write('checklist.md', '执行清单', 'checklist', checklist);
    await write('materials.md', '相关材料与出处', 'brief', materialText);

    const nextSteps = [
      '核对草稿与材料，需要改的直接在工作台编辑保存',
      '对外发送需要你自己完成，系统没有发送通道',
      '办完后标记事项完成，过程记录会保留'
    ];
    let action: { id: string; status: string } | null = null;
    if (who) {
      action = await context.tools.call<{ id: string; status: string }>('action.propose', {
        kind: 'send-message', target: who, content: draft,
        note: '预览对象和内容；本机不会自动发送，确认后需要你手动发出'
      });
    }
    const actionNote = action
      ? action.status === 'pending'
        ? '；一个发给' + who + '的消息待你确认'
        : action.status === 'approved'
          ? '；发给' + who + '的消息已确认，发送需要你手动完成'
          : '；对外消息已按你的选择取消'
      : '';
    const output: TaskOutput = {
      summary: '已准备草稿、执行清单和 ' + materials.length + ' 条材料入口' + actionNote,
      findings: [], materials, schedule, artifacts,
      pendingActions: action ? [action.id] : [], nextSteps,
      coverage: workOutput?.coverage ?? 'partial', evidence: workOutput?.evidence ?? []
    };
    if (action && action.status === 'pending') {
      return { type: 'confirm', output, message: '对外消息已准备好，等待确认' };
    }
    if (action && action.status === 'rejected') {
      output.nextSteps = ['需要发送时，手动复制草稿内容即可'];
    }
    return { type: 'done', output, message: '本地产物已准备' };
  };

  return { orchestrator, work, memory, schedule, execute };
}

/** 汇总所有子任务结果，失败也保留已完成部分，供页面回看。 */
function summarize(children: WorkTask[], timeZone: string): TaskOutput {
  const role = (id: RoleId) => children.find(child => child.role === id);
  const work = role('work');
  const memory = role('memory');
  const schedule = role('schedule');
  const execute = role('execute');
  const workOutput = outputOf(work);
  const memoryOutput = outputOf(memory);
  const scheduleOutput = outputOf(schedule);
  const executeOutput = outputOf(execute);
  const failed = children.filter(child => child.status === 'failed' || child.status === 'cancelled');
  const findings = workOutput?.findings ?? [];
  const lines: string[] = [];
  if (work) lines.push('工作：' + (work.failure ? '失败（' + work.failure.message + '）' : (workOutput?.summary ?? '未完成')));
  if (memory) lines.push('记忆：' + (memory.failure ? '失败（' + memory.failure.message + '）' : (memoryOutput?.summary ?? '未完成')));
  if (schedule) lines.push('安排：' + (schedule.failure ? '失败（' + schedule.failure.message + '）' : (scheduleOutput?.summary ?? '未完成')));
  if (execute) lines.push('执行：' + (execute.failure ? '失败（' + execute.failure.message + '）' : (executeOutput?.summary ?? '未完成')));
  if (!findings.length && work && !work.failure) {
    lines.push('这次没有识别到要跟进的事项，请补充对象、内容或时间。');
  }
  const nextSteps = [
    ...(executeOutput?.nextSteps ?? []),
    ...(scheduleOutput?.schedule?.conflicts.length ? ['先确认时间冲突：' +
      scheduleOutput.schedule.conflicts.slice(0, 2).map(value => value.a + ' 与 ' + value.b).join('；')] : []),
    ...(findings.some(finding => finding.confidence === 'suggestion') ? ['确认含糊的时间或责任人'] : []),
    ...(failed.length ? ['重试失败的步骤或手动补齐：' + failed.map(child => child.role).join('、')] : [])
  ];
  return {
    summary: lines.join('；'),
    findings,
    materials: memoryOutput?.materials ?? [],
    schedule: scheduleOutput?.schedule ?? null,
    artifacts: executeOutput?.artifacts ?? [],
    pendingActions: executeOutput?.pendingActions ?? [],
    nextSteps: [...new Set(nextSteps)].slice(0, 6),
    coverage: failed.length ? 'partial' : (workOutput?.coverage ?? 'partial'),
    evidence: workOutput?.evidence ?? []
  };
}
