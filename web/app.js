'use strict';
const $ = selector => document.querySelector(selector);
const state = { overview: null, tasks: [], selected: null, filter: 'active', view: 'tasks', query: '',
  detailId: null, detailRevision: null, draftDirty: false, toastTimer: null };
let draftCache;
try { draftCache = JSON.parse(localStorage.getItem('jws-drafts') || '{}'); } catch { draftCache = {}; }
let device = localStorage.getItem('jws-workbench-device');
if (!device) { device = 'desktop-' + crypto.randomUUID(); localStorage.setItem('jws-workbench-device', device); }
const labels = { commitment: '承诺', request: '待处理请求', meeting: '会议与约见', pickup: '快递取件', todo: '待办' };
const statuses = { open: '进行中', review: '待确认', waiting: '等待对方', done: '已完成', cancelled: '已取消' };
function node(tag, className, text) { const element = document.createElement(tag); if (className) element.className = className; if (text !== undefined) element.textContent = text; return element; }
function button(text, className, action) { const element = node('button', className, text); element.type = 'button'; element.addEventListener('click', action); return element; }
async function api(path, body, method = 'POST') {
  const options = { headers: {} };
  if (body !== undefined) { options.method = method; options.headers['content-type'] = 'application/json'; options.body = JSON.stringify(body); }
  const response = await fetch(path, options);
  let result; try { result = await response.json(); } catch { throw new Error('服务未返回有效结果，请稍后重试'); }
  if (!response.ok) { const error = new Error(result.error || '操作未完成'); error.status = response.status; throw error; }
  return result;
}
function time(value, options = {}) {
  if (value === null || value === undefined) return '时间待安排';
  return new Intl.DateTimeFormat('zh-CN', { timeZone: state.overview?.timeZone || 'Asia/Shanghai', month: 'numeric', day: 'numeric',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23', ...options }).format(value);
}
function localInput(value) {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: state.overview.timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(value);
  const p = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
}
function dueLabel(task) {
  if (!task.dueAt) return '时间待安排';
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: state.overview.timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(task.dueAt);
  const today = day === state.overview.day;
  const date = today ? '今天' : time(task.dueAt, { hour: undefined, minute: undefined });
  return date + (task.duePrecision === 'day' ? '' : ' ' + time(task.dueAt, { month: undefined, day: undefined }));
}
function toast(text, error = false) {
  clearTimeout(state.toastTimer);
  const element = $('#toast'); element.textContent = text; element.className = 'toast' + (error ? ' error' : '');
  state.toastTimer = setTimeout(() => element.classList.add('hidden'), 4500);
}
function saveDraftCache() { localStorage.setItem('jws-drafts', JSON.stringify(draftCache)); }
function renderOverview() {
  const overview = state.overview;
  $('#date-label').textContent = new Intl.DateTimeFormat('zh-CN', { timeZone: overview.timeZone, month: 'long', day: 'numeric', weekday: 'long' }).format(overview.now);
  $('#brief-title').textContent = overview.summary.overdue ? `有 ${overview.summary.overdue} 件事已过期，先接住它们。` :
    overview.summary.open ? '今天，先把答应的事推进一步。' : '重要的事，我会替你记住。';
  $('#brief-body').textContent = overview.briefing;
  $('#metrics').replaceChildren(...[
    ['待推进', overview.summary.open, false], ['今天到期', overview.summary.dueToday, overview.summary.dueToday > 0],
    ['需你确认', overview.summary.review, false], ['今天完成', overview.summary.completedToday, false]
  ].map(([label, value, urgent]) => { const element = node('div', 'metric' + (urgent ? ' urgent' : '')); element.append(node('strong', '', String(value)), node('span', '', label)); return element; }));
  $('#nav-task-count').textContent = String(overview.summary.open);
  $('#service-state').textContent = '本机服务已连接';
  const [start, end] = overview.settings.quietHours;
  $('#quiet-label').textContent = `静默 ${String(start).padStart(2, '0')}:00–${String(end).padStart(2, '0')}:00`;
  $('#space-label').textContent = overview.settings.demo ? '演示空间 · 数据独立' : '本机空间';
  $('#space-label').classList.toggle('demo', overview.settings.demo);
  $('#source-status').textContent = `已归档 ${overview.sources.total} 条来源 · ${overview.memories.people.length} 位相关人 · ${overview.memories.projects.length} 个项目`;
  $('#reminder-status').textContent = `${overview.settings.desktopReminders ? '电脑提醒' : '工作台跟踪'} · 今日提醒 ${overview.reminderBudget.used}/${overview.reminderBudget.limit}`;
  if (overview.error || overview.reminderError) $('#service-state').textContent = overview.error || overview.reminderError;
}
function filteredTasks() {
  return state.tasks.filter(task => (state.filter === 'active' ? ['open', 'waiting'].includes(task.status) :
    state.filter === 'review' ? task.status === 'review' : ['done', 'cancelled'].includes(task.status)) &&
    (!state.query || [task.title, task.person, task.project].join(' ').toLowerCase().includes(state.query.toLowerCase())));
}
function renderList() {
  const tasks = filteredTasks();
  $('#list-count').textContent = tasks.length + ' 件';
  for (const tab of document.querySelectorAll('[data-filter]')) { const active = tab.dataset.filter === state.filter; tab.classList.toggle('active', active); tab.setAttribute('aria-selected', String(active)); }
  if (!tasks.length) {
    const empty = node('div', 'empty-state'); empty.append(node('h3', '', state.query ? '没有匹配的事' : state.filter === 'done' ? '办完的事，会留在这里。' : state.filter === 'review' ? '目前没有需要你确认的事。' : '目前没有待推进的事。'),
      node('p', '', state.query ? '换一个人名、项目或关键词试试。' : '收到明确承诺、待办或取件信息后，会自动进入清单，并保留来源。'));
    $('#task-list').replaceChildren(empty); return;
  }
  $('#task-list').replaceChildren(...tasks.map(task => {
    const row = button('', 'task-row' + (task.id === state.selected ? ' selected' : ''), () => selectTask(task.id));
    row.setAttribute('aria-label', task.title + '，' + statuses[task.status]);
    row.append(node('span', 'task-indicator ' + task.status));
    const body = node('div', 'task-row-body'); body.append(node('div', 'task-title', task.title));
    const meta = node('div', 'task-meta');
    if (task.person) meta.append(node('span', '', task.person));
    if (task.project) meta.append(node('span', '', task.project + '项目'));
    meta.append(node('span', '', labels[task.kind]));
    if (task.status === 'waiting') meta.append(node('span', '', '等待对方'));
    if (task.preparation && !['done', 'cancelled'].includes(task.status)) meta.append(node('span', 'prepared', task.preparation.materials.length ? `草稿与 ${task.preparation.materials.length} 条关联已备` : '草稿已备'));
    body.append(meta); row.append(body);
    const overdue = task.dueAt && task.dueAt < state.overview.now && ['open', 'waiting'].includes(task.status);
    row.append(node('div', 'task-date' + (overdue ? ' overdue' : ''), ['done', 'cancelled'].includes(task.status) ? statuses[task.status] : (overdue ? '已过期 · ' : '') + dueLabel(task)));
    return row;
  }));
}
function selectTask(id) { state.selected = id; state.detailId = null; renderList(); renderDetail(true); }
function detailSection(title) { const section = node('section', 'detail-section'); section.append(node('h3', '', title)); return section; }
async function perform(task, action, values = {}) {
  const revision = state.detailId === task.id ? state.detailRevision : task.revision;
  try {
    await api('/api/tasks/' + task.id, { action, revision, ...values }, 'PATCH');
    if (action === 'save-draft' || action === 'prepare') { delete draftCache[task.id]; saveDraftCache(); state.draftDirty = false; }
    if (action === 'done' || action === 'cancel') state.filter = 'done';
    if (action === 'reopen' || action === 'confirm') state.filter = 'active';
    await refresh(true);
    const messages = { done: '已标记完成，后续提醒已停止', confirm: '已接下，开始跟踪', reopen: '已重新打开，继续跟踪', cancel: '已取消', snooze: '已延后一小时', wait: '已记下等待对方', reschedule: '时间已更新', prepare: '相关记录和草稿已更新', 'save-draft': '草稿已保存，尚未发送' };
    toast(messages[action] || '已保存');
  } catch (error) {
    if (error.status === 409) await refresh(true);
    toast(error.message, true);
  }
}
function renderDetail(force = false) {
  const task = state.tasks.find(value => value.id === state.selected);
  if (!task || (!force && state.draftDirty && state.detailId === task.id) || (!force && state.detailId === task.id && state.detailRevision === task.revision)) return;
  state.detailId = task.id; state.detailRevision = task.revision;
  const panel = node('div', 'fade-in');
  const top = node('div', 'detail-topline'); top.append(node('span', 'task-kind', labels[task.kind]), node('span', 'status-pill ' + task.status, statuses[task.status])); panel.append(top);
  panel.append(node('h2', 'detail-title', task.title));
  const attributes = node('div', 'detail-attributes');
  if (task.person) attributes.append(node('span', '', '相关人 · ' + task.person));
  if (task.project) attributes.append(node('span', '', task.project + '项目'));
  attributes.append(node('span', '', '截止 · ' + dueLabel(task))); panel.append(attributes, node('p', 'detail-reason', task.reason));
  const actions = node('div', 'detail-actions');
  if (task.status === 'review') actions.append(button('确认接下', 'button primary', () => perform(task, 'confirm')));
  else if (!['done', 'cancelled'].includes(task.status)) {
    actions.append(button('标记完成', 'button primary', () => perform(task, 'done')), button('延后一小时', 'button', () => perform(task, 'snooze', { remindAt: Math.max(Date.now(), task.remindAt || 0) + 3600000 })), button('等待对方', 'button subtle', () => perform(task, 'wait')));
  } else actions.append(button('重新打开', 'button', () => perform(task, 'reopen')));
  if (!['done', 'cancelled'].includes(task.status)) actions.append(button('取消', 'button subtle', () => perform(task, 'cancel')));
  panel.append(actions);
  const source = detailSection('为什么记下这件事');
  for (const evidence of task.evidence.slice(0, 3)) { source.append(node('blockquote', 'source-quote', evidence.quote), button('查看原始记录 · ' + time(evidence.createdAt), 'text-button', () => showSource(evidence.itemId))); }
  panel.append(source);
  if (task.preparation) {
    const context = detailSection('已关联的记录');
    if (!task.preparation.materials.length) context.append(node('p', 'muted', '暂未找到足够相关的记录。新资料到达后，会继续补充关联。'));
    for (const material of task.preparation.materials) { const row = node('div', 'material-row'); row.append(button(material.title, 'text-button', () => showSource(material.itemId)), node('p', '', material.reason)); context.append(row); }
    panel.append(context);
    const draft = detailSection('已准备的草稿');
    const textarea = node('textarea', 'draft-input'); textarea.id = 'draft-text'; textarea.setAttribute('aria-label', '可编辑的回复或备忘草稿'); textarea.maxLength = 10000;
    textarea.value = draftCache[task.id] ?? task.preparation.draft;
    state.draftDirty = textarea.value !== task.preparation.draft;
    textarea.addEventListener('input', () => { draftCache[task.id] = textarea.value; state.draftDirty = textarea.value !== task.preparation.draft; saveDraftCache(); });
    draft.append(textarea);
    const draftActions = node('div', 'draft-actions');
    draftActions.append(node('span', 'draft-note', task.preparation.notice || '尚未发送，核对后由你决定。'));
    const draftButtons = node('div', 'detail-actions'); draftButtons.append(button('保存草稿', 'button subtle', () => perform(task, 'save-draft', { draft: textarea.value })), button('复制', 'button', async () => {
      try { await navigator.clipboard.writeText(textarea.value); toast('草稿已复制'); }
      catch { textarea.focus(); textarea.select(); toast('已选中草稿，请复制所选文字'); }
    }));
    draftActions.append(draftButtons); draft.append(draftActions);
    const steps = node('ol', 'step-list'); task.preparation.nextSteps.forEach(step => steps.append(node('li', '', step))); draft.append(steps);
    draft.append(button('重新准备', 'text-button', () => {
      if ((state.draftDirty || task.preparation.editedAt) && !confirm('重新准备会替换已编辑的草稿。是否继续？')) return;
      perform(task, 'prepare');
    })); panel.append(draft);
  }
  if (!['done', 'cancelled'].includes(task.status)) {
    const schedule = detailSection('后续安排');
    schedule.append(node('p', 'muted', task.remindAt ? '下次提醒 · ' + time(task.remindAt) : '尚未安排提醒。可以补充具体时间。'));
    const form = node('form', 'schedule-form'); const input = node('input'); input.type = 'datetime-local'; input.setAttribute('aria-label', '修改截止时间');
    input.value = localInput(task.dueAt || Date.now() + 86400000);
    const save = node('button', 'button', '修改截止时间'); save.type = 'submit'; form.append(input, save);
    form.addEventListener('submit', event => { event.preventDefault(); perform(task, 'reschedule', { localDue: input.value }); }); schedule.append(form); panel.append(schedule);
  }
  const history = detailSection('这件事的过程');
  for (const event of task.history.slice(-7).reverse()) { const row = node('div', 'history-item'); row.append(node('time', '', time(event.at)), node('span', '', event.text)); history.append(row); }
  panel.append(history);
  $('#task-detail').replaceChildren(panel);
}
function renderMemory() {
  const content = node('div');
  for (const [title, items] of [['相关的人', state.overview.memories.people], ['正在关联的项目', state.overview.memories.projects]]) {
    const section = node('section', 'memory-section'); section.append(node('h3', '', title));
    if (!items.length) section.append(node('p', 'muted', '收到带有人名或项目的承诺与待办后，会在这里保留关联。'));
    for (const item of items) {
      const row = button('', 'memory-row', () => { state.query = item.name; $('#search').value = item.name; state.filter = 'active'; switchView('tasks'); renderList(); const first = filteredTasks()[0]; if (first) selectTask(first.id); });
      row.append(node('strong', '', item.name), node('span', '', `${item.tasks} 件关联 · ${item.open} 件未结束 · ${item.evidenceIds.length} 条来源`)); section.append(row);
    }
    content.append(section);
  }
  $('#memory-content').replaceChildren(content);
}
function renderActivity() {
  const activities = state.overview.activity;
  if (!activities.length) { $('#activity-content').replaceChildren(node('div', 'empty-state', '还没有过程记录。每次记下、准备、提醒和完成都会留痕。')); return; }
  $('#activity-content').replaceChildren(...activities.map(event => {
    const row = node('div', 'activity-row'); row.append(node('time', '', time(event.at)));
    const content = node('div'); const task = state.tasks.find(value => value.id === event.taskId);
    if (task) content.append(button(task.title, 'text-button', () => { switchView('tasks'); selectTask(task.id); }));
    content.append(node('p', '', event.text)); row.append(content); return row;
  }));
}
function switchView(view) {
  state.view = view;
  for (const element of document.querySelectorAll('[data-view]')) element.classList.toggle('active', element.dataset.view === view);
  for (const name of ['tasks', 'memory', 'activity', 'work', 'market', 'mobile']) $('#' + name + '-view').classList.toggle('hidden', name !== view);
  document.body.classList.toggle('work-view', view === 'work');
  document.body.classList.toggle('market-view', view === 'market');
  document.body.classList.toggle('mobile-view', view === 'mobile');
  if (view === 'work') void refreshWork();
  if (view === 'market') void refreshMarket(true);
  if (view === 'mobile' && typeof refreshMobile === 'function') void refreshMobile();
}
async function showSource(id) {
  try {
    const source = await api('/api/items/' + encodeURIComponent(id));
    $('#source-title').textContent = source.title || source.ai?.title || '原始记录';
    $('#source-meta').textContent = [source.app, source.source, time(source.createdAt)].filter(Boolean).join(' · ');
    $('#source-body').textContent = source.text;
    $('#source-dialog').showModal();
  } catch (error) { toast(error.message, true); }
}
let refreshing = null;
function refresh(forceDetail = false) {
  if (refreshing) return forceDetail ? refreshing.then(() => refresh(true)) : refreshing;
  refreshing = (async () => {
  try {
    const [overview, list] = await Promise.all([api('/api/assistant'), api('/api/tasks')]);
    state.overview = overview; state.tasks = list.tasks;
    if (!state.selected && state.tasks.length) state.selected = state.tasks[0].id;
    renderOverview(); renderList(); renderDetail(forceDetail); renderMemory(); renderActivity();
  } catch (error) {
    $('#service-state').textContent = '本机服务暂未连接';
    if (!state.overview || forceDetail) toast(error.message, true);
  }
  })().finally(() => { refreshing = null; });
  return refreshing;
}
let pendingSubmission;
try { pendingSubmission = JSON.parse(localStorage.getItem('jws-pending-command') || 'null'); } catch { pendingSubmission = null; }
$('#command').value = localStorage.getItem('jws-command') || '';
$('#command').addEventListener('input', event => localStorage.setItem('jws-command', event.target.value));
$('#capture-form').addEventListener('submit', async event => {
  event.preventDefault(); const text = $('#command').value.trim();
  if (!text) { $('#command-error').textContent = '先写下需要我跟进的事。'; $('#command').focus(); return; }
  $('#capture-submit').disabled = true; $('#command-error').textContent = '';
  if (!pendingSubmission || pendingSubmission.text !== text) pendingSubmission = { text, kind: 'text', source: 'workbench', device, clientId: 'work-' + crypto.randomUUID(), createdAt: Date.now() };
  localStorage.setItem('jws-pending-command', JSON.stringify(pendingSubmission));
  try {
    const ack = await api('/api/items', pendingSubmission);
    pendingSubmission = null;
    localStorage.removeItem('jws-pending-command');
    if ($('#command').value.trim() === text) { $('#command').value = ''; localStorage.removeItem('jws-command'); }
    await refresh(true);
    const task = state.tasks.find(value => value.evidence.some(source => source.itemId === ack.id));
    if (task) { state.filter = task.status === 'review' ? 'review' : 'active'; switchView('tasks'); selectTask(task.id); toast(task.status === 'review' ? '已记下，责任人或时间需要确认' : '已记下，草稿与下一步已准备'); }
    else toast('信息已收好，暂未识别到明确的待办。');
  } catch (error) { $('#command-error').textContent = error.message + '，输入已保留。'; }
  finally { $('#capture-submit').disabled = false; }
});
for (const nav of document.querySelectorAll('[data-view]')) nav.addEventListener('click', () => {
  switchView(nav.dataset.view);
  history.replaceState(null, '', nav.dataset.view === 'tasks' ? location.pathname : '#' + nav.dataset.view);
});
for (const tab of document.querySelectorAll('[data-filter]')) tab.addEventListener('click', () => { state.filter = tab.dataset.filter; renderList(); const first = filteredTasks()[0]; if (first) selectTask(first.id); });
$('#search').addEventListener('input', event => { state.query = event.target.value; renderList(); });
$('#refresh').addEventListener('click', () => refresh(true));
$('#close-source').addEventListener('click', () => $('#source-dialog').close());
void refresh();
setInterval(() => { if (!document.hidden) { void refresh(); if (state.view === 'work') void refreshWork(); if (state.view === 'market') void refreshMarket(); if (state.view === 'mobile' && typeof refreshMobile === 'function') void refreshMobile(); } }, 5000);

// ── 协作视图 ─────────────────────────────────────────────
const workState = { overview: null, selected: null, detail: null, refreshing: false };
const workLabels = { queued: '排队', running: '运行中', waiting: '等待前序', waiting_confirm: '待你确认', paused: '已暂停', verifying: '待核对', succeeded: '完成', failed: '失败', cancelled: '已取消' };
const roleLabels = { orchestrator: '统筹', work: '工作', memory: '记忆', schedule: '安排', execute: '执行' };
const workTerminal = ['succeeded', 'failed', 'cancelled'];

function workStatusPill(status) { return node('span', 'work-status ' + status, workLabels[status] || status); }
function emptyWorkDetail() {
  const empty = node('div', 'empty-detail');
  empty.append(node('span', 'detail-symbol', '⌘'), node('h3', '', '谁接了手，交回了什么。'),
    node('p', '', '选择一次协作，查看任务树、依据材料、产物和每一步的状态。'));
  return empty;
}
function workSection(title) { const section = node('section', 'detail-section'); section.append(node('h3', '', title)); return section; }

function renderWorkList() {
  const overview = workState.overview;
  if (!overview) return;
  const list = $('#work-list');
  $('#work-count').textContent = overview.roots.length ? `${overview.roots.length} 次协作 · ${overview.stats.artifacts} 份产物` : '';
  $('#nav-work-count').textContent = overview.stats.waitingConfirm ? String(overview.stats.waitingConfirm) : '';
  if (!overview.roots.length) {
    list.replaceChildren(node('div', 'empty-state', '还没有协作。把一件要办的事分派下去，角色会取背景、查安排、准备草稿。'));
    return;
  }
  list.replaceChildren(...overview.roots.map(root => {
    const row = node('button', 'task-row' + (root.id === workState.selected ? ' selected' : ''));
    row.type = 'button';
    const marker = root.status === 'waiting_confirm' ? ' review' : root.status === 'succeeded' ? ' done' : root.status === 'failed' ? ' review' : '';
    row.append(node('span', 'task-indicator' + marker));
    const body = node('div', 'task-row-body');
    body.append(node('span', 'task-title', root.title));
    const meta = node('div', 'work-row-meta');
    meta.append(workStatusPill(root.status));
    if (root.childCount) meta.append(node('span', '', root.childCount + ' 个步骤'));
    if (root.artifactCount) meta.append(node('span', '', root.artifactCount + ' 份产物'));
    if (root.pendingActions) meta.append(node('span', '', root.pendingActions + ' 个待确认'));
    body.append(meta);
    row.append(body, node('span', 'task-date', time(root.createdAt)));
    row.addEventListener('click', () => {
      workState.selected = root.id;
      workState.detail = null;
      renderWorkList();
      void refreshWork();
    });
    return row;
  }));
}

function workNode(detail, task) {
  const wrap = node('div', 'work-node');
  const head = node('div', 'work-node-head');
  head.append(node('span', 'role-chip ' + task.role, roleLabels[task.role] || task.role), node('strong', '', task.title), workStatusPill(task.status));
  head.append(node('span', 'work-node-time', task.startedAt ? time(task.startedAt) : ''));
  wrap.append(head);
  if (task.output?.summary) wrap.append(node('p', '', task.output.summary));
  if (task.failure) wrap.append(node('p', 'work-failure', '失败：' + task.failure.message));
  if (task.status === 'waiting_confirm') {
    const actions = (detail.actions || []).filter(action => action.taskId === task.id && action.status === 'pending');
    if (actions.length) wrap.append(node('p', 'work-next', '有一个对外动作等你确认，见下方。'));
  }
  const children = detail.tasks.filter(value => value.parentId === task.id);
  if (children.length) {
    const tree = node('div', 'work-tree');
    for (const child of children) tree.append(workNode(detail, child));
    wrap.append(tree);
  }
  return wrap;
}

function workActionCard(action) {
  const card = node('div', 'work-action');
  card.append(node('h4', '', '待确认的对外动作'));
  card.append(node('p', '', `对象：${action.target}。${action.note || ''}`));
  card.append(node('blockquote', '', action.content));
  const row = node('div', 'detail-actions');
  row.append(button('确认并记录', 'button primary', () => void decideWorkAction(action, 'confirm')));
  row.append(button('拒绝这个动作', 'button subtle danger', () => void decideWorkAction(action, 'reject')));
  card.append(row);
  return card;
}

async function decideWorkAction(action, kind) {
  try {
    await api('/api/work/' + action.rootId + '/act', { action: kind, actionId: action.id });
    toast(kind === 'confirm' ? '已记录。发送需要你手动完成，系统没有发消息通道' : '已拒绝这个对外动作');
    await refreshWork();
  } catch (error) { toast(error.message, true); }
}

async function actOnWork(rootId, action) {
  try {
    await api('/api/work/' + rootId + '/act', { action });
    toast(action === 'cancel' ? '已取消未执行的步骤' : '已重新排队');
    await refreshWork();
  } catch (error) { toast(error.message, true); }
}

async function showArtifact(rootId, artifact) {
  try {
    const result = await api('/api/work/' + rootId + '/artifacts/' + artifact.id);
    $('#source-title').textContent = result.title;
    $('#source-meta').textContent = `${artifact.kind} · ${time(artifact.createdAt)} · ${artifact.bytes} 字节`;
    $('#source-body').textContent = result.content;
    $('#source-dialog').showModal();
  } catch (error) { toast(error.message, true); }
}

function renderWorkDetail() {
  const panel = $('#work-detail');
  const detail = workState.detail;
  if (!detail) { panel.replaceChildren(emptyWorkDetail()); return; }
  const root = detail.root;
  const wrap = node('div', 'fade-in');
  const top = node('div', 'detail-topline');
  top.append(node('span', 'task-kind', '协作'), workStatusPill(root.status));
  wrap.append(top);
  wrap.append(node('h2', 'detail-title', root.title));

  const attrs = node('div', 'detail-attributes');
  attrs.append(node('span', '', '创建 ' + time(root.createdAt)));
  const totalTools = detail.tasks.reduce((sum, task) => sum + (task.usage?.tools ?? 0), 0);
  const totalMillis = detail.tasks.reduce((sum, task) => sum + (task.usage?.millis ?? 0), 0);
  attrs.append(node('span', '', `工具 ${totalTools} 次 · ${(totalMillis / 1000).toFixed(1)} 秒`));
  attrs.append(node('span', '', `步骤 ${root.usage.tasks}/${root.budget.maxTasks}`));
  wrap.append(attrs);

  const actions = node('div', 'detail-actions');
  actions.append(button('刷新', 'button subtle', () => void refreshWork()));
  if (!workTerminal.includes(root.status)) actions.append(button('取消', 'button subtle danger', () => void actOnWork(root.id, 'cancel')));
  if (root.status === 'failed' || root.status === 'paused') actions.append(button('重试', 'button subtle', () => void actOnWork(root.id, root.status === 'paused' ? 'resume' : 'retry')));
  wrap.append(actions);

  if (root.output?.summary) wrap.append(node('p', 'work-summary', root.output.summary));
  else if (root.failure) wrap.append(node('p', 'work-summary', '失败原因：' + root.failure.message));

  for (const action of (detail.actions || []).filter(value => value.status === 'pending')) wrap.append(workActionCard(action));

  const inputs = root.inputs || [];
  if (inputs.length) {
    const section = workSection('这次交办');
    for (const input of inputs) {
      if (input.kind === 'assignment') section.append(node('p', 'work-input', input.text));
      else if (input.kind === 'source') {
        const row = button('打开来源 ' + input.itemId.slice(0, 8), 'text-button', () => void showSource(input.itemId));
        section.append(row);
      }
    }
    wrap.append(section);
  }

  const tree = workSection('任务树');
  const children = detail.tasks.filter(task => task.parentId === root.id);
  if (children.length) {
    const column = node('div');
    for (const child of children) column.append(workNode(detail, child));
    tree.append(column);
  } else {
    tree.append(node('p', 'work-empty-tree', '统筹还没有拆出步骤，或者这一步已经结束。'));
  }
  wrap.append(tree);

  if (root.output?.evidence?.length) {
    const section = workSection('依据来源');
    for (const evidence of root.output.evidence) {
      section.append(node('p', 'source-quote', evidence.quote));
      section.append(button(`打开来源 ${evidence.itemId.slice(0, 8)} · ${time(evidence.at)}`, 'text-button', () => void showSource(evidence.itemId)));
    }
    wrap.append(section);
  }

  if (root.output?.materials?.length) {
    const section = workSection('相关材料');
    for (const material of root.output.materials) {
      const row = node('p', 'work-input');
      row.append(node('strong', '', material.title + ' '), node('span', '', '· ' + material.reason));
      if (material.ref.kind === 'item') row.append(node('span', '', ' '), button('打开', 'text-button', () => void showSource(material.ref.id)));
      section.append(row);
    }
    wrap.append(section);
  }

  if ((detail.artifacts || []).length) {
    const section = workSection('产物');
    for (const artifact of detail.artifacts) {
      const row = button('', 'work-artifact', () => void showArtifact(root.id, artifact));
      row.append(node('span', '', artifact.title), node('span', '', `${artifact.kind} · ${artifact.bytes} 字节`));
      row.firstChild?.classList.add('task-title');
      section.append(row);
    }
    wrap.append(section);
  }

  if (root.output?.nextSteps?.length) {
    const section = workSection('下一步');
    const list = node('ul', 'work-next');
    for (const step of root.output.nextSteps) list.append(node('li', '', step));
    section.append(list);
    wrap.append(section);
  }

  const events = (detail.events || []).slice(-40);
  if (events.length) {
    const section = workSection('过程');
    const list = node('ol', 'work-events');
    for (const event of events) {
      const row = node('li', 'work-event');
      row.append(node('time', '', time(event.at)), node('span', '', event.message));
      list.append(row);
    }
    section.append(list);
    wrap.append(section);
  }

  panel.replaceChildren(wrap);
}

async function refreshWork(selectId) {
  if (workState.refreshing) return;
  workState.refreshing = true;
  void loadWorkSources();
  const listScroll = $('#work-list').scrollTop;
  const detailScroll = $('#work-detail').scrollTop;
  try {
    const overview = await api('/api/work');
    workState.overview = overview;
    if (selectId) workState.selected = selectId;
    else if (!workState.selected || !overview.roots.some(root => root.id === workState.selected)) {
      workState.selected = overview.roots.length ? overview.roots[0].id : null;
    }
    renderWorkList();
    if (workState.selected) {
      const detail = await api('/api/work/' + workState.selected);
      workState.detail = detail;
    } else {
      workState.detail = null;
    }
    renderWorkDetail();
    $('#work-list').scrollTop = listScroll;
    $('#work-detail').scrollTop = detailScroll;
    $('#work-error').textContent = '';
  } catch (error) {
    $('#work-error').textContent = error.message;
  } finally {
    workState.refreshing = false;
  }
}

$('#work-form').addEventListener('submit', async event => {
  event.preventDefault();
  const text = $('#work-command').value.trim();
  if (!text) { $('#work-error').textContent = '先写下要分派的事。'; $('#work-command').focus(); return; }
  $('#work-submit').disabled = true;
  $('#work-error').textContent = '';
  try {
    const created = await api('/api/work', { text });
    $('#work-command').value = '';
    workState.selected = created.id;
    workState.detail = null;
    await refreshWork(created.id);
    toast('已分派给统筹角色，正在取背景和准备下一步');
  } catch (error) { $('#work-error').textContent = error.message; }
  finally { $('#work-submit').disabled = false; }
});

const initialView = location.hash.replace('#', '');


let workSourcesLoaded = false;
async function loadWorkSources() {
  if (workSourcesLoaded) return;
  try {
    const result = await api('/api/items?limit=6');
    if (!result.items.length) return;
    const select = $('#work-source');
    for (const item of result.items) {
      const option = document.createElement('option');
      option.value = item.id;
      option.textContent = (item.title || item.ai?.title || item.text.split('\n')[0] || '来源').slice(0, 40);
      select.append(option);
    }
    workSourcesLoaded = true;
    $('#work-source-row').classList.remove('hidden');
  } catch { /* 来源列表不可用不影响文本交办 */ }
}

$('#work-source').addEventListener('change', async event => {
  const itemId = event.target.value;
  if (!itemId) return;
  event.target.value = '';
  $('#work-submit').disabled = true;
  $('#work-error').textContent = '';
  try {
    const created = await api('/api/work', { itemId });
    workState.selected = created.id;
    workState.detail = null;
    await refreshWork(created.id);
    toast('已从来源分派，工作角色会先读原文');
  } catch (error) { $('#work-error').textContent = error.message; }
  finally { $('#work-submit').disabled = false; }
});

// ── 行情视图 ─────────────────────────────────────────────
const marketState = { data: null, lastRefresh: 0 };

function marketNumber(value, digits = 2) {
  return new Intl.NumberFormat('en-US', { maximumFractionDigits: value < 1 ? 4 : digits, minimumFractionDigits: 0 }).format(value);
}

function marketRuleText(rule) {
  const base = rule.symbol.replace(/-USDT$/, '');
  if (rule.type === 'change24h') return base + ' 24 小时涨跌达到 ' + rule.value + '%';
  return base + (rule.type === 'price-above' ? ' 高于 ' : ' 低于 ') + marketNumber(rule.value) + ' USDT';
}

async function refreshMarket(force = false) {
  window.refreshCrypto?.(force);
  if (!force && Date.now() - marketState.lastRefresh < 15000) return;
  marketState.lastRefresh = Date.now();
  try {
    const data = await api('/api/external');
    marketState.data = data;
    renderMarket();
  } catch (error) {
    const status = $('#market-status');
    if (status) status.replaceChildren(node('span', 'error', '行情服务暂不可用：' + error.message));
  }
}

function renderMarket() {
  const data = marketState.data;
  if (!data) return;
  $('#market-updated').textContent = data.lastTickAt ? '上次采集 ' + time(data.lastTickAt) : '等待第一轮采集';
  const chips = [];
  if (!data.enabled) chips.push(node('span', 'error', '外部感知未开启：在 hub/config.json 把 external.enabled 设为 true 后重启'));
  else chips.push(node('span', '', '每 ' + Math.round(data.intervalMs / 1000) + ' 秒采集一次 OKX 公开行情'));
  if (data.notify) chips.push(node('span', '', '触发后进入币圈预警，共用顶部电脑预警开关与每日额度'));
  else chips.push(node('span', '', '触发只写来源，不弹电脑提醒'));
  if (data.lastError) chips.push(node('span', 'error', '最近一次失败：' + data.lastError));
  $('#market-status').replaceChildren(...chips);

  const grid = $('#market-grid');
  if (!data.symbols.length) {
    grid.replaceChildren(node('div', 'market-empty', '还没有关注任何交易对。'));
  } else {
    grid.replaceChildren(...data.symbols.map(row => {
      const quote = row.quote;
      const wrap = node('div', 'market-quote');
      wrap.append(node('span', 'market-symbol', row.symbol.replace('-', ' / ')));
      if (!quote) {
        wrap.append(node('div', 'market-price', '—'), node('div', 'market-change waiting', '等待第一轮采集'));
        wrap.append(node('div', 'market-range', '数据来自 OKX 公开接口'));
        return wrap;
      }
      const up = quote.change24h >= 0;
      wrap.append(node('div', 'market-price', marketNumber(quote.last)));
      wrap.append(node('div', 'market-change ' + (up ? 'up' : 'down'), (up ? '+' : '') + quote.change24h.toFixed(2) + '%'));
      wrap.append(node('div', 'market-range', '24 小时 ' + marketNumber(quote.low24h) + ' – ' + marketNumber(quote.high24h)));
      wrap.append(node('div', 'market-time', '行情时间 ' + time(quote.at)));
      return wrap;
    }));
  }

  const rules = $('#market-rules');
  rules.replaceChildren(node('h3', '', '关注规则'));
  if (!data.rules.length) {
    rules.append(node('p', 'market-empty', '还没有规则。在 hub/config.json 的 external.rules 里加到价或涨跌幅条件。'));
  } else {
    for (const rule of data.rules) {
      const row = node('div', 'market-rule');
      row.append(node('span', '', marketRuleText(rule)));
      row.append(node('span', rule.armed ? 'armed' : 'fired',
        rule.armed ? '已布防' : '已触发' + (rule.lastTriggeredAt ? ' ' + time(rule.lastTriggeredAt) : '')));
      rules.append(row);
    }
  }

  const events = $('#market-events');
  events.replaceChildren(node('h3', '', '最近触发'));
  if (!data.recent.length) {
    events.append(node('p', 'market-empty', '还没有触发。条件满足时会在这里留一条来源。'));
  } else {
    for (const event of data.recent) {
      const row = node('div', 'market-event');
      row.append(node('time', '', time(event.at)));
      row.append(button(event.title, 'text-button', () => void showSource(event.itemId)));
      events.append(row);
    }
  }
}

if (['tasks', 'work', 'memory', 'activity', 'market', 'mobile'].includes(initialView)) switchView(initialView);
