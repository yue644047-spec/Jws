/**
 * The control architecture: what a task is, which chain it takes, and when it is
 * allowed to move on.
 *
 * Three levels, three chains:
 *   simple  DeepSeek handles it, Jws does the tools, you get told
 *   complex Antigravity breaks it down and dispatches, DeepSeek builds, Codex reviews
 *   major   same as complex, but Codex and Antigravity must both pass the gate
 *
 * Everything here is a pure function so the decision can be tested without a
 * kernel, a manager CLI or a git repository.
 */

export const LEVELS = ['simple', 'complex', 'major'];

export const LEVEL_LABEL = { simple: '简单任务', complex: '复杂任务', major: '重大任务' };

/** The four documents a task carries between models. */
export const DOCUMENTS = {
  requirement: 'requirement.md',
  dispatch: 'task.md',
  execution: round => `deepseek-${String(round)}.md`,
  review: reviewer => `review-${reviewer}.md`,
  acceptance: 'acceptance.md',
};

const CODE_WORDS = ['实现', '开发', '重构', '修复', '迁移', '接入', '改造', '新增', '接口', '数据库', '测试', '部署', '升级', '性能', '报错', '异常'];
const HEAVY_WORDS = ['上线', '发布', '支付', '权限', '鉴权', '安全', '数据迁移', '多仓库', '生产环境', '紧急', '回滚', '灰度'];
const LIGHT_WORDS = ['提醒', '查一下', '查询', '整理', '总结', '记录', '日程', '计划', '笔记', '列个', '看看'];

/** Score a task from its text and its surroundings. Every point keeps its reason. */
export function triage(input = {}) {
  const explicit = input.level === undefined ? undefined : normalizeLevel(input.level);
  if (explicit) return { level: explicit, reasons: [{ weight: 0, text: '你指定了' + LEVEL_LABEL[explicit] }], score: 0 };

  const haystack = [input.title, input.prompt, input.document].filter(value => typeof value === 'string').join('\n');
  const reasons = [];
  let score = 0;

  if (input.gitProject === true) { score += 2; reasons.push({ weight: 2, text: '目标是代码仓库' }); }
  for (const word of CODE_WORDS) if (haystack.includes(word)) { score += 2; reasons.push({ weight: 2, text: '含开发动作：「' + word + '」' }); break; }
  for (const word of HEAVY_WORDS) if (haystack.includes(word)) { score += 3; reasons.push({ weight: 3, text: '含重大信号：「' + word + '」' }); break; }
  for (const word of LIGHT_WORDS) if (haystack.includes(word)) { score -= 2; reasons.push({ weight: -2, text: '偏日常事务：「' + word + '」' }); break; }
  if (input.push === true) { score += 1; reasons.push({ weight: 1, text: '要求提交并推送' }); }
  if (typeof input.document === 'string' && input.document.length > 200) { score += 1; reasons.push({ weight: 1, text: '附了需求文档' }); }
  if (input.schedule && input.schedule !== 'manual') { score -= 1; reasons.push({ weight: -1, text: '按计划重复执行' }); }

  const level = score >= 5 ? 'major' : score >= 2 ? 'complex' : 'simple';
  if (!reasons.length) reasons.push({ weight: 0, text: '没有开发信号，按简单任务处理' });
  return { level, reasons, score };
}

export function normalizeLevel(value) {
  const text = String(value ?? '').trim().toLowerCase();
  if (text === '简单' || text === 'simple') return 'simple';
  if (text === '复杂' || text === 'complex') return 'complex';
  if (text === '重大' || text === 'major') return 'major';
  return undefined;
}

/**
 * Which execution shape a level maps onto in the current engine.
 *
 * The architecture wants dispatch and review in separate hands. Today the bridge
 * runs one manager process that dispatches and reviews in the same run, so the
 * wired reviewer is that same manager. Reviewers listed in `pending` are part of
 * the target architecture and are shown as 待接入 until the two-run flow exists.
 */
export function route(level, availability) {
  if (level === 'simple') return { workflow: 'dsh', manager: 'codex', dispatch: 'deepseek', reviewers: [], pending: [], push: false };
  // 本机装了哪些命令，链路就长什么样：派工交给 Antigravity，验收交给其余的独立一方。
  const codex = availability?.codex !== false;
  const antigravity = availability?.antigravity !== false;
  const dispatch = antigravity ? 'antigravity' : 'codex';
  const reviewers = [];
  if (codex) reviewers.push('codex');
  if (antigravity && level === 'major') reviewers.push('antigravity');
  if (!reviewers.length) reviewers.push(dispatch);
  return { workflow: 'managed', manager: dispatch, dispatch, reviewers, pending: [], push: true };
}

/** The chain shown in the UI; ids match the progress kept on each run. */
export function plan(level, availability) {
  const routeRow = route(level, availability);
  if (level === 'simple') {
    return {
      level, label: LEVEL_LABEL[level],
      stages: [
        { id: 'understand', actor: 'deepseek', title: '理解并直接处理' },
        { id: 'tools', actor: 'jws', title: '提醒 · 日程 · 查询' },
        { id: 'record', actor: 'jws', title: '写回任务记录' },
        { id: 'notify', actor: 'jws', title: '通知你' },
      ],
      reviewers: [], dispatchActor: 'deepseek',
    };
  }
  const reviewStage = reviewer => ({ id: 'review:' + reviewer, actor: reviewer, title: reviewer === 'antigravity' ? '派工方独立验收' : '独立审查与测试', wired: routeRow.reviewers.includes(reviewer) });
  return {
    level, label: LEVEL_LABEL[level],
    stages: [
      { id: 'dispatch', actor: routeRow.dispatch, title: '拆解需求并派工' },
      { id: 'execute', actor: 'deepseek', title: '执行实现' },
      ...routeRow.reviewers.map(reviewStage),
      ...routeRow.pending.map(reviewer => ({ ...reviewStage(reviewer), title: '第二道独立验收（待接入）', wired: false })),
      { id: 'gate', actor: 'jws', title: '验收闸门' },
      { id: 'push', actor: 'git', title: '提交并推送' },
    ],
    reviewers: routeRow.reviewers, pending: routeRow.pending, dispatchActor: routeRow.dispatch,
  };
}

/**
 * Turn whatever the bridge reports into a stage status list. Deriving instead of
 * storing keeps the chain honest even when a run is resumed after a restart.
 */
export function progress(level, job) {
  const chain = plan(level);
  if (level === 'simple') {
    const state = job?.state ?? 'queued';
    const row = state === 'completed' ? ['done', 'done', 'done', 'done']
      : state === 'running' ? ['active', 'pending', 'pending', 'pending']
      : state === 'failed' || state === 'needs_attention' ? ['failed', 'pending', 'pending', 'pending']
      : ['pending', 'pending', 'pending', 'pending'];
    return { ...chain, stages: chain.stages.map((stage, index) => ({ ...stage, status: row[index] })) };
  }
  const state = job?.state ?? null;
  const reviewed = new Set();
  if (job?.review?.reviewer) reviewed.add(job.review.reviewer);
  for (const row of job?.reviews ?? []) if (row?.reviewer) reviewed.add(row.reviewer);

  const status = chain.stages.map(stage => {
    if (stage.wired === false) return 'pending';
    if (stage.id === 'dispatch') return state && state !== 'queued' ? 'done' : 'pending';
    if (stage.id === 'execute') return state && ['awaiting_review', 'reviewing', 'approved', 'changes_requested', 'blocked', 'committed', 'pushed', 'push_failed'].includes(state) ? 'done' : state === 'running' || state === 'queued' ? 'active' : 'pending';
    if (stage.id.startsWith('review:')) {
      const reviewer = stage.id.slice('review:'.length);
      if (reviewed.has(reviewer)) return 'done';
      if (['approved', 'committed', 'pushed', 'push_failed'].includes(state)) return 'done';
      if (state === 'changes_requested' || state === 'blocked') return 'failed';
      return state === 'reviewing' || state === 'awaiting_review' ? 'active' : 'pending';
    }
    if (stage.id === 'gate') {
      if (['approved', 'committed', 'pushed', 'push_failed'].includes(state)) return 'done';
      if (state === 'changes_requested' || state === 'blocked') return 'failed';
      const ready = chain.reviewers.every(reviewer => reviewed.has(reviewer));
      return ready && state === 'reviewing' ? 'active' : 'pending';
    }
    if (stage.id === 'push') {
      if (state === 'pushed') return 'done';
      if (state === 'push_failed') return 'failed';
      if (state === 'committed') return 'active';
      return state === 'approved' ? 'active' : 'pending';
    }
    return 'pending';
  });
  return { ...chain, stages: chain.stages.map((stage, index) => ({ ...stage, status: status[index] })) };
}

/** A gate only opens when every required reviewer has recorded a pass. */
export function gate(level, reviews = []) {
  const required = route(level).reviewers;
  if (!required.length) return { pass: true, waiting: [], verdict: 'pass' };
  const byReviewer = new Map();
  for (const row of reviews) if (row?.reviewer) byReviewer.set(row.reviewer, row.verdict);
  const waiting = required.filter(reviewer => !byReviewer.has(reviewer));
  const failed = required.filter(reviewer => ['needs_changes', 'blocked'].includes(byReviewer.get(reviewer)));
  if (failed.length) return { pass: false, waiting: [], failed, verdict: byReviewer.get(failed[0]) };
  if (waiting.length) return { pass: false, waiting, verdict: 'waiting' };
  return { pass: true, waiting: [], verdict: 'pass' };
}

/** Levels that are allowed to push; a simple task never touches git. */
export function mayPush(level, requested) {
  return level !== 'simple' && requested === true;
}
