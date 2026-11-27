'use strict';
const $ = selector => document.querySelector(selector);
const ACTIVE = ['queued', 'running', 'cancelling'];
const STATUS = { queued: '排队中', running: '执行中', cancelling: '正在停止', completed: '已返回', failed: '执行失败', cancelled: '已停止', interrupted: '运行中断', needs_attention: '需要核对' };
const PAGES = { tasks: ['工作空间', '交办'], projects: ['工作空间', '项目'], notes: ['工作空间', '资料'], harnesses: ['工作空间', 'Harness'], inbox: ['感知与跟进', '收集箱'], followup: ['感知与跟进', '事项跟进'], crypto: ['感知与跟进', '币圈研究'], mobile: ['感知与跟进', '手机提醒'], settings: ['工作空间', '设置'] };
const state = { data: null, library: { projects: [], notes: [] }, view: 'tasks', filter: 'all', selected: null, detail: null, detailKey: '', selectedRun: null, noteId: null, sourceId: null, sources: [], refreshing: false, detailLoading: false, compose: false, noteEditing: false, connected: false };
const followups = {};
let toastTimer;

function el(tag, className, value) { const node = document.createElement(tag); if (className) node.className = className; if (value !== undefined) node.textContent = value; return node; }
function button(label, className, click) { const node = el('button', className, label); node.type = 'button'; node.addEventListener('click', click); return node; }
function toast(message, error = false) { const node = $('#toast'); node.textContent = message; node.className = 'toast' + (error ? ' error' : ''); clearTimeout(toastTimer); toastTimer = setTimeout(() => node.classList.add('hidden'), 4500); }
async function api(path, value, method = 'POST') {
  const response = await fetch(path, value === undefined ? { cache: 'no-store' } : { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(value) });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || '本机请求没有完成');
  return data;
}
function fmt(at, options) { return at ? new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', ...options }).format(at) : '尚未执行'; }
function stamp(at) { return fmt(at, { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }); }
function clock(at) { return fmt(at, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }); }
function toDatetime(at) { const parts = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(at); return parts.replace(' ', 'T'); }
function inputTime(value) { return new Date(value + ':00+08:00').getTime(); }
function statusBadge(status, fallback = '等待安排') { return el('span', 'status ' + (status ?? ''), STATUS[status] ?? fallback); }
function empty(title, body, big = false) { const node = el('div', big ? 'empty-detail' : 'empty'); if (big) node.append(el('span', 'empty-symbol', '· · ·')); node.append(el(big ? 'h2' : 'strong', '', title), el('p', '', body)); return node; }
function scheduleLabel(task) {
  if (task.schedule.kind === 'manual') return '即时交办';
  if (task.paused) return '自动计划已暂停';
  if (task.schedule.kind === 'once') return task.nextRunAt ? stamp(task.nextRunAt) + ' 执行' : '单次计划已触发';
  return '每 ' + task.schedule.minutes + ' 分钟' + (task.nextRunAt ? ' · 下次 ' + stamp(task.nextRunAt) : '');
}
function field(label, control, wide = false) { const wrapper = el('label', wide ? 'form-wide' : ''); wrapper.append(el('span', '', label), control); return wrapper; }
function option(select, value, label, disabled = false) { const opt = el('option', '', label); opt.value = value; opt.disabled = disabled; select.append(opt); return opt; }
function input(type, label, value = '') { const node = el('input'); node.type = type; node.setAttribute('aria-label', label); node.value = value; return node; }
function readDraft(key = 'workbench-draft') { try { return JSON.parse(localStorage.getItem(key) || '{}'); } catch { return {}; } }
async function openPath(path) {
  if (!path) return;
  try {
    if (window.workbenchDesktop) await window.workbenchDesktop.openPath(path);
    else { await navigator.clipboard.writeText(path); toast('路径已复制'); }
  } catch (error) { toast(error.message, true); }
}
async function pickDirectory(control) {
  if (!window.workbenchDesktop) { control.focus(); toast('请在输入框填写本机绝对路径'); return; }
  try { const path = await window.workbenchDesktop.pickDirectory(); if (path) { control.value = path; control.dispatchEvent(new Event('input', { bubbles: true })); } } catch (error) { toast(error.message, true); }
}

function switchPage(view) {
  if (!PAGES[view]) return;
  state.view = view;
  for (const [name, [kicker, title]] of Object.entries(PAGES)) {
    $('#' + name + '-page').classList.toggle('hidden', name !== view);
    if (name === view) { $('#page-title').textContent = title; $('#page-kicker').textContent = kicker; }
  }
  document.querySelectorAll('[data-view]').forEach(node => node.classList.toggle('active', node.dataset.view === view));
  localStorage.setItem('workbench-view', view);
  if (['followup', 'crypto', 'mobile'].includes(view)) {
    const frame = $('#' + view + '-frame');
    if (!frame.getAttribute('src')) frame.src = '/jarvis#' + ({ followup: 'tasks', crypto: 'market', mobile: 'mobile' }[view]);
  }
  if (view === 'projects') renderProjects();
  if (view === 'notes') { renderNotes(); if (!state.noteEditing && !state.noteId) $('#note-detail').replaceChildren(empty('资料留在手边', '选择一份资料阅读，或新建工作笔记。DSH 历史资料会以只读方式展示。', true)); }
  if (view === 'harnesses') renderHarnesses();
  if (view === 'settings') renderSettings();
  if (view === 'inbox') void refreshSources();
}

function newTask(preset = {}) {
  switchPage('tasks'); state.selected = preset.id ?? null; state.detail = null; state.detailKey = ''; state.selectedRun = null; state.compose = true;
  localStorage.removeItem('workbench-selected'); renderTaskList(); renderComposer(preset);
}
function renderComposer(preset = {}) {
  const draftKey = preset.id ? 'workbench-draft-' + preset.id : 'workbench-draft';
  const storedDraft = readDraft(draftKey);
  const draft = { ...preset, ...storedDraft, ...(preset.id ? {} : preset) };
  const panel = el('div', 'detail-inner entrance');
  const header = el('div', 'detail-top'); const workflowBadge = el('span', 'status completed', ''); header.append(workflowBadge);
  panel.append(header, el('h2', 'detail-heading', preset.id ? '编辑交办与计划' : '交给工作台一件事'), el('p', 'detail-sub', preset.id ? '修改只影响后续执行，已经交回的轮次仍然保留。' : '写清目标、工作目录和你希望收到的结果。'));
  const form = el('form'); form.id = 'task-form';
  const prompt = el('textarea', 'task-prompt'); prompt.id = 'task-prompt'; prompt.name = 'prompt'; prompt.required = true; prompt.maxLength = 20000; prompt.placeholder = '例如：检查这个项目的启动流程，修复问题，并把验证结果和修改说明交给我。'; prompt.value = draft.prompt ?? '';
  const promptLabel = el('label', 'form-label', '交办内容'); promptLabel.htmlFor = prompt.id;
  form.append(promptLabel, prompt);
  const upload = input('file', '选择需求文档'); upload.id = 'task-document'; upload.accept = '.md,.markdown,.txt,.docx,.pdf';
  let removedDocument = false;
  const documentNote = el('p', 'field-note');
  const existingDocument = preset.inputDocument?.name || '';
  const clearDocument = button('移除文档', 'button subtle', () => { upload.value = ''; removedDocument = true; updateDocument(); });
  const updateDocument = () => {
    const name = upload.files?.[0]?.name || (!removedDocument ? existingDocument : '');
    documentNote.textContent = name ? '已选择：' + name : '可选 Markdown、TXT、Word 或 PDF（最多 500 KB，可提取文字）。';
    clearDocument.classList.toggle('hidden', !name); prompt.required = !name;
  };
  upload.addEventListener('change', () => { if (upload.files?.length) removedDocument = false; updateDocument(); });
  const documentField = el('div', 'form-options'); documentField.append(field('需求文档', upload, true), documentNote, clearDocument); form.append(documentField); updateDocument();
  const grid = el('div', 'form-grid');
  const level = el('select'); level.id = 'task-level'; level.setAttribute('aria-label', '任务分级');
  option(level, 'auto', '自动判断'); option(level, 'simple', '简单任务'); option(level, 'complex', '复杂任务'); option(level, 'major', '重大任务');
  level.value = draft.level || 'auto';
  const workflow = el('select'); workflow.id = 'task-workflow'; workflow.setAttribute('aria-label', '任务流程');
  option(workflow, 'dsh', 'DeepSeek 统筹'); option(workflow, 'managed', 'Codex 总控 · DeepSeek 编码'); option(workflow, 'antigravity', 'Antigravity 总控 · DeepSeek 编码');
  workflow.value = draft.workflow === 'managed' && draft.manager === 'antigravity' ? 'antigravity' : draft.workflow || 'dsh';
  const project = el('select'); project.setAttribute('aria-label', '选择项目');
  option(project, '', '自定义工作目录');
  state.library.projects.filter(row => row.exists).forEach(row => option(project, row.path, row.name));
  const cwd = input('text', '工作目录', draft.cwd || state.data?.workspaceRoot || ''); cwd.id = 'task-cwd'; cwd.required = true;
  project.value = [...project.options].some(opt => opt.value === cwd.value) ? cwd.value : '';
  const target = el('select'); target.id = 'task-target'; target.setAttribute('aria-label', '执行工具');
  option(target, 'auto', '由 DSH 判断是否委派');
  for (const row of state.data?.harnesses ?? []) option(target, row.id, row.name + (row.available ? '' : ' · 未发现'), !row.available);
  target.value = draft.target && [...target.options].some(opt => opt.value === draft.target && !opt.disabled) ? draft.target : 'auto';
  const targetField = field('委派工具', target);
  const levelField = field('任务分级', level);
  const workflowField = field('任务流程', workflow);
  grid.append(levelField, workflowField, field('项目', project), targetField);
  const updateLevel = () => { workflowField.classList.toggle('hidden', level.value !== 'auto'); };
  level.addEventListener('change', updateLevel); updateLevel();
  const path = el('div', 'path-field'); path.append(cwd, button('选择目录', 'button', () => pickDirectory(cwd))); grid.append(field('工作目录', path, true));
  const mode = el('select'); mode.setAttribute('aria-label', '执行时间');
  option(mode, 'now', '现在执行'); option(mode, 'once', '指定时间'); option(mode, 'interval', '周期执行'); mode.value = draft.mode || 'now';
  const modeField = field('执行时间', mode); const scheduleFields = el('div', 'form-wide schedule-fields');
  const at = input('datetime-local', '北京时间执行时间', draft.at || toDatetime(Date.now() + 3600000));
  const interval = el('select'); interval.setAttribute('aria-label', '周期分钟数');
  for (const [value, label] of [[15, '每 15 分钟'], [30, '每 30 分钟'], [60, '每小时'], [360, '每 6 小时'], [1440, '每 24 小时'], [10080, '每 7 天']]) option(interval, value, label);
  interval.value = String(draft.interval || 60);
  const updateSchedule = () => {
    scheduleFields.replaceChildren(); at.required = mode.value === 'once';
    if (mode.value === 'once') scheduleFields.append(field('执行时间 · 北京时间', at));
    if (mode.value === 'interval') scheduleFields.append(field('执行周期 · 首次在一个周期后触发', interval));
    scheduleFields.classList.toggle('hidden', mode.value === 'now');
  };
  mode.addEventListener('change', updateSchedule); updateSchedule();
  grid.append(modeField, scheduleFields); form.append(grid);
  const details = el('details', 'form-options'); details.append(el('summary', '', '允许 DSH 委派的工具'));
  const choices = [];
  for (const row of state.data?.harnesses ?? []) {
    if (!row.available) continue;
    const choice = input('checkbox', '允许委派 ' + row.name); choice.checked = !draft.allowedHarnesses || draft.allowedHarnesses.includes(row.id); choice.value = row.id; choices.push(choice);
    const label = el('label'); label.append(choice, document.createTextNode(row.name)); details.append(label);
  }
  if (!choices.length) details.append(el('p', 'field-note', '暂未发现其他工具，交办由 DSH 执行。'));
  const managedOptions = el('div', 'form-options');
  const push = input('checkbox', '验收通过后提交并推送'); push.checked = draft.push ?? true;
  const pushLabel = el('label'); pushLabel.append(push, document.createTextNode('验收通过后提交并推送当前分支')); managedOptions.append(pushLabel);
  const bridgeNote = el('p', 'field-note'); managedOptions.append(bridgeNote);
  form.append(details, managedOptions);
  const error = el('p', 'inline-error'); error.setAttribute('role', 'alert'); error.id = 'task-form-error';
  const submitText = () => preset.id ? '保存交办' : workflow.value !== 'dsh' ? '启动' + (workflow.value === 'antigravity' ? ' Antigravity' : ' Codex') + ' 总控' : mode.value === 'now' ? '交给 DSH' : '保存执行计划';
  const submit = el('button', 'primary', submitText()); submit.type = 'submit'; submit.id = 'task-submit';
  const updateWorkflow = () => {
    const managed = workflow.value !== 'dsh', manager = workflow.value === 'antigravity' ? 'Antigravity' : 'Codex';
    workflowBadge.textContent = managed ? manager + ' 派工与验收' : 'DSH 接单与统筹';
    targetField.classList.toggle('hidden', managed); details.classList.toggle('hidden', managed); managedOptions.classList.toggle('hidden', !managed);
    if (managed) mode.value = 'now'; mode.disabled = managed; updateSchedule();
    const info = state.data?.orchestrator;
    bridgeNote.textContent = managed ? (workflow.value === 'antigravity' && !info?.antigravity?.cliAvailable ? '已发现的桌面版需要另装 agy 命令才能自动调用；详情见「Harness」页面。' : info?.bridge === 'running' ? 'DeepSeek 工作台桥接已启动；总控验收后才会记录通过。' : '请先启动 DeepSeek 工作台桥接，启动方法见「Harness」页面。') : '';
    submit.textContent = submitText();
  };
  workflow.addEventListener('change', updateWorkflow); updateWorkflow();
  mode.addEventListener('change', () => { submit.textContent = submitText(); });
  const draftStatus = el('span', 'muted', storedDraft.prompt ? '已恢复上次草稿' : '');
  const line = el('div', 'submit-line'); line.append(draftStatus, submit); form.append(error, line);
  project.addEventListener('change', () => { if (project.value) { cwd.value = project.value; save(); } });
  const save = () => { localStorage.setItem(draftKey, JSON.stringify({ prompt: prompt.value, cwd: cwd.value, level: level.value, workflow: workflow.value === 'antigravity' ? 'managed' : workflow.value, manager: workflow.value === 'antigravity' ? 'antigravity' : 'codex', push: push.checked, target: target.value, mode: mode.value, at: at.value, interval: Number(interval.value) })); draftStatus.textContent = '草稿已保留'; };
  form.addEventListener('input', save); form.addEventListener('change', save);
  form.addEventListener('submit', async event => {
    event.preventDefault(); if (submit.disabled) return;
    submit.disabled = true; submit.textContent = '正在交办…'; error.textContent = '';
    try {
      const file = upload.files?.[0]; let document;
      if (file) {
        if (!file.size || file.size > 500000) throw new Error('需求文档为空或超过 500 KB');
        const base64 = await new Promise((resolveFile, rejectFile) => {
          const reader = new FileReader(); reader.onerror = () => rejectFile(new Error('读取需求文档失败')); reader.onload = () => resolveFile(String(reader.result).split(',').at(-1)); reader.readAsDataURL(file);
        });
        document = { name: file.name, base64 };
      }
      const managed = workflow.value !== 'dsh';
      const pickedLevel = level.value === 'auto' ? undefined : level.value;
      const schedule = mode.value === 'once' ? { kind: 'once', at: inputTime(at.value) } : mode.value === 'interval' ? { kind: 'interval', minutes: Number(interval.value) } : { kind: 'manual' };
      const result = await api(preset.id ? '/api/workbench/tasks/' + preset.id + '/act' : '/api/workbench/tasks', { ...(preset.id ? { action: 'update' } : {}), ...(document ? { document } : {}), removeDocument: removedDocument && !document, prompt: prompt.value, cwd: cwd.value, ...(pickedLevel ? { level: pickedLevel } : { workflow: managed ? 'managed' : 'dsh', manager: workflow.value === 'antigravity' ? 'antigravity' : 'codex' }), push: push.checked, target: managed ? 'auto' : target.value, allowedHarnesses: choices.filter(choice => choice.checked).map(choice => choice.value), schedule });
      localStorage.removeItem(draftKey); state.compose = false; state.selected = result.task.id; state.selectedRun = null;
      localStorage.setItem('workbench-selected', result.task.id);
      await refresh(true); toast(preset.id ? '交办与计划已更新' : managed ? '总控任务已进入队列' : schedule.kind === 'manual' ? '交办已进入 DSH 队列' : '执行计划已保存');
    } catch (failure) { error.textContent = failure.message; submit.disabled = false; submit.textContent = submitText(); }
  });
  panel.append(form); $('#task-detail').replaceChildren(panel);
}

function renderTaskList() {
  if (!state.data) return;
  const query = $('#task-search').value.trim().toLowerCase();
  const tasks = state.data.tasks.filter(task => !task.archived && (!query || (task.title + task.prompt + task.cwd).toLowerCase().includes(query)) && (state.filter === 'all' || (state.filter === 'active' && ACTIVE.includes(task.latestRun?.status)) || (state.filter === 'scheduled' && task.schedule.kind !== 'manual') || (state.filter === 'attention' && ['failed', 'interrupted', 'needs_attention'].includes(task.latestRun?.status))));
  $('#task-count').textContent = tasks.length + ' 项';
  const nodes = tasks.map(task => {
    const row = button('', 'task-row' + (task.id === state.selected ? ' selected' : ''), () => selectTask(task.id));
    row.setAttribute('aria-pressed', String(task.id === state.selected));
    row.append(el('span', 'row-title', task.title));
    const meta = el('span', 'row-meta'); meta.append(statusBadge(task.latestRun?.status, task.paused ? '已暂停' : '已安排'), el('time', '', clock(task.latestRun?.createdAt || task.createdAt))); row.append(meta);
    row.append(el('span', 'row-project', task.schedule.kind === 'manual' ? task.cwd.replaceAll('\\', '/').split('/').at(-1) : scheduleLabel(task))); return row;
  });
  $('#task-list').replaceChildren(...(nodes.length ? nodes : [empty(state.filter === 'all' ? '还没有交办' : '这里暂时没有任务', state.filter === 'all' ? '写下第一件事，让 DSH 接手。' : '其他交办可在「全部」中查看。')]));
}

async function selectTask(id) {
  state.selected = id; state.compose = false; state.detailKey = ''; state.selectedRun = null;
  localStorage.setItem('workbench-selected', id); renderTaskList();
  $('#task-detail').replaceChildren(empty('正在读取交办', '读取执行记录与结果…', true));
  await refreshDetail(true);
}
async function action(task, kind, values = {}) {
  try {
    await api('/api/workbench/tasks/' + task.id + '/act', { action: kind, ...values });
    state.selectedRun = null; await refresh(true);
    const messages = { run: '新一轮已加入队列', cancel: '已请求停止本轮执行', pause: '自动计划已暂停', resume: '自动计划已恢复', archive: '交办已归档', followup: '补充指令已加入队列' };
    toast(messages[kind] || '已保存');
    if (kind === 'archive') newTask();
  } catch (error) { toast(error.message, true); }
}
async function refreshDetail(force = false) {
  if (!state.selected || state.compose || state.detailLoading) return;
  const selected = state.selected;
  state.detailLoading = true;
  try {
    const detail = await api('/api/workbench/tasks/' + selected);
    if (state.selected !== selected || state.compose) return;
    const key = JSON.stringify(detail) + ':' + state.selectedRun;
    state.detail = detail;
    if (force || key !== state.detailKey) { state.detailKey = key; renderTaskDetail(); }
  } catch (error) { toast(error.message, true); }
  finally { state.detailLoading = false; }
}
function markdown(text) {
  const container = el('div', 'result'); const lines = String(text).split('\n'); let code = null, list = null, paragraph = [];
  const inline = (target, value) => {
    for (const part of value.split(/(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\(https?:\/\/[^\s)]+\))/g)) {
      if (part.startsWith('**') && part.endsWith('**')) target.append(el('strong', '', part.slice(2, -2)));
      else if (part.startsWith('`') && part.endsWith('`')) target.append(el('code', '', part.slice(1, -1)));
      else {
        const match = part.match(/^\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)$/);
        if (match) { const link = el('a', '', match[1]); link.href = match[2]; link.target = '_blank'; link.rel = 'noopener noreferrer'; target.append(link); }
        else target.append(document.createTextNode(part));
      }
    }
  };
  const flush = () => { if (paragraph.length) { const p = el('p'); inline(p, paragraph.join('\n')); container.append(p); paragraph = []; } list = null; };
  for (const line of lines) {
    if (line.startsWith('```')) { flush(); if (code) { container.append(el('pre', '', code.join('\n'))); code = null; } else code = []; continue; }
    if (code) { code.push(line); continue; }
    if (!line.trim()) { flush(); continue; }
    if (/^#{1,4}\s/.test(line)) { flush(); const heading = el('h3'); inline(heading, line.replace(/^#{1,4}\s+/, '')); container.append(heading); continue; }
    if (/^[-*]\s|^\d+\.\s/.test(line)) { if (paragraph.length) flush(); if (!list) { list = el('ul'); container.append(list); } const li = el('li'); inline(li, line.replace(/^(?:[-*]|\d+\.)\s+/, '')); list.append(li); continue; }
    if (line.startsWith('> ')) { flush(); const quote = el('blockquote'); inline(quote, line.slice(2)); container.append(quote); continue; }
    list = null; paragraph.push(line);
  }
  if (code) container.append(el('pre', '', code.join('\n'))); flush(); return container;
}
function renderTaskDetail() {
  const detail = state.detail; if (!detail || detail.task.id !== state.selected) return;
  const task = detail.task, run = detail.runs.find(run => run.id === state.selectedRun) || detail.runs[0];
  const panel = el('div', 'detail-inner'); const top = el('div', 'detail-top'); top.append(el('span', 'source-kind', task.schedule.kind === 'manual' ? '交办记录' : '自动执行计划'));
  if (detail.runs.length > 1) {
    const picker = el('select', 'run-picker'); picker.setAttribute('aria-label', '选择执行轮次');
    detail.runs.forEach((entry, index) => option(picker, entry.id, (index === 0 ? '最新一轮 · ' : '') + stamp(entry.createdAt)));
    picker.value = run.id; picker.addEventListener('change', () => { state.selectedRun = picker.value; renderTaskDetail(); }); top.append(picker);
  } else top.append(statusBadge(run?.status, task.paused ? '自动计划已暂停' : '已安排'));
  const managed = task.workflow === 'managed';
  const managerName = task.manager === 'antigravity' ? 'Antigravity' : 'Codex';
  panel.append(top, el('h2', 'detail-heading', task.title), el('p', 'detail-sub', task.cwd + '\n' + (managed ? managerName + ' 总控 · DeepSeek 工作台' + (task.push ? ' · 验收后推送' : '') : scheduleLabel(task))));
  const chain = run?.chain ?? task.chain;
  if (chain?.stages?.length) {
    const strip = el('div', 'chain-strip');
    strip.append(el('span', 'chain-level', chain.label ?? '链路'));
    chain.stages.forEach(stage => {
      const chip = el('span', 'chain-chip ' + (stage.status || 'pending'));
      chip.append(el('span', 'chain-dot'), el('span', '', stage.title));
      strip.append(chip);
    });
    if (chain.gate && chain.gate.verdict !== 'pass') strip.append(el('span', 'chain-gate', chain.gate.verdict === 'waiting' ? '等待验收' : '验收未通过'));
    panel.append(strip);
  }
  const actions = el('div', 'detail-actions');
  const active = detail.runs.find(entry => ACTIVE.includes(entry.status));
  if (active) actions.append(button(active.status === 'cancelling' ? '正在停止…' : managed ? '停止总控' : '停止本轮', 'button danger', () => action(task, 'cancel')));
  else actions.append(button('再执行一轮', 'button', () => action(task, 'run')));
  if (task.schedule.kind !== 'manual') actions.append(button(task.paused ? '恢复自动计划' : '暂停自动计划', 'button', () => action(task, task.paused ? 'resume' : 'pause')));
  actions.append(button('打开工作目录', 'button subtle', () => openPath(task.cwd)));
  if (run?.handoffDir) actions.append(button('打开交接文档', 'button', () => openPath(run.handoffDir)));
  if (!active) actions.append(button('编辑交办', 'button subtle', () => newTask({ ...task, mode: task.schedule.kind === 'manual' ? 'now' : task.schedule.kind, at: task.nextRunAt ? toDatetime(task.nextRunAt) : toDatetime(Date.now() + 3600000), interval: task.schedule.minutes ?? 60 })), button('归档', 'button subtle', () => action(task, 'archive')));
  panel.append(actions, el('div', 'section-label', run?.followup ? '本轮补充指令' : '交办内容'), el('div', 'instruction', run?.prompt || task.prompt));
  if (task.inputDocument) panel.append(el('p', 'field-note', '需求文档：' + task.inputDocument.name));
  if (!run) panel.append(empty(task.paused ? '自动计划已暂停' : '已经排入计划', task.paused ? '恢复自动计划后，DSH 才会在下个执行时间接手。' : '执行时间到达后，这里会保留 DSH 的实际过程和结果。'));
  else {
    if (ACTIVE.includes(run.status)) {
      const current = el('div', 'running-state'); current.append(el('span', 'running-mark', run.status === 'queued' ? '·' : '↳'));
      const content = el('div'); content.append(el('strong', '', STATUS[run.status]), el('p', '', run.status === 'queued' ? '等待前一项交办结束。' : run.status === 'cancelling' ? managed ? '正在停止总控；DeepSeek 工作台会话需另行核对。' : '正在停止内核与委派工作，已发生的变更会保留。' : run.events.at(-1)?.text || (managed ? managerName + ' 正在准备派工。' : 'DSH 正在读取交办与工作区。'))); current.append(content); panel.append(current);
    }
    if (run.error) { const error = el('p', 'inline-error', run.error); error.setAttribute('role', 'alert'); panel.append(error); }
    if (managed && run.managed) {
      panel.append(el('div', 'section-label', 'DeepSeek 工作台会话'), el('p', 'project-path', run.managed.sessionId));
      if (run.managed.lastResponse) { const worker = el('details'); worker.append(el('summary', 'timeline-summary', '查看 DeepSeek 交回的结果')); worker.append(markdown(run.managed.lastResponse)); panel.append(worker); }
      const docs = el('div', 'detail-actions');
      if (run.managed.workerDocument) docs.append(button('打开 DeepSeek 回复文档', 'button subtle', () => openPath(run.managed.workerDocument)));
      if (run.managed.reviewDocument) docs.append(button('打开验收报告', 'button subtle', () => openPath(run.managed.reviewDocument)));
      panel.append(docs);
    }
    const output = run.output || (!ACTIVE.includes(run.status) ? run.messages.at(-1)?.text : '');
    if (output) {
      const resultHeading = el('div', 'detail-top'); resultHeading.append(el('div', 'section-label', '交回的结果'), statusBadge(run.status)); panel.append(resultHeading, markdown(output));
      const buttons = el('div', 'detail-actions');
      if (run.artifact) buttons.append(button('打开结果文件', 'button', () => openPath(run.artifact)));
      buttons.append(button('复制结果', 'button subtle', async () => { try { await navigator.clipboard.writeText(output); toast('结果已复制'); } catch { toast('无法访问剪贴板', true); } })); panel.append(buttons);
    } else if (run.messages.length && ACTIVE.includes(run.status)) {
      const interim = el('details'); interim.append(el('summary', 'timeline-summary', 'DSH 的阶段说明')); interim.append(markdown(run.messages.at(-1).text)); panel.append(interim);
    }
    const process = el('details'); process.open = ACTIVE.includes(run.status); process.append(el('summary', 'timeline-summary', '执行过程 · ' + (run.events.length + 1 + Number(Boolean(run.startedAt)) + Number(Boolean(run.finishedAt))) + ' 条记录'));
    const timeline = el('ol', 'timeline');
    const events = [{ at: run.createdAt, text: '交办进入本机队列' }, ...(run.startedAt ? [{ at: run.startedAt, text: managed ? managerName + ' 总控接手' : 'DSH 接手执行' }] : []), ...run.events];
    if (run.finishedAt) events.push({ at: run.finishedAt, text: STATUS[run.status] });
    events.forEach(event => { const row = el('li'); row.append(el('time', '', clock(event.at)), el('span', '', event.text + (event.outcome === 'failed' ? ' · 工具返回错误' : ''))); timeline.append(row); }); process.append(timeline); panel.append(process);
  }
  if (!active && run && (!managed || ['awaiting_review', 'reviewing', 'changes_requested', 'blocked'].includes(run.managed?.state))) {
    const form = el('form', 'followup-form'); const label = el('label', 'form-label', '补充指令，继续这项交办'); const textarea = el('textarea'); textarea.required = true; textarea.maxLength = 20000; textarea.id = 'followup-prompt'; label.htmlFor = textarea.id; textarea.placeholder = '补充要求、核对结果，或让 DSH 继续下一步…'; textarea.value = followups[task.id] || '';
    textarea.addEventListener('input', () => { followups[task.id] = textarea.value; });
    const submit = el('button', 'button', '继续交办'); submit.type = 'submit'; const line = el('div', 'submit-line'); line.append(el('span', 'muted', managed ? managerName + ' 继续处理原 DeepSeek 会话' : '沿用本项交办的 DSH 会话'), submit); form.append(label, textarea, line);
    form.addEventListener('submit', async event => { event.preventDefault(); if (submit.disabled) return; submit.disabled = true; try { await api('/api/workbench/tasks/' + task.id + '/act', { action: 'followup', prompt: textarea.value }); followups[task.id] = ''; state.selectedRun = null; await refresh(true); toast('补充指令已加入队列'); } catch (error) { toast(error.message, true); submit.disabled = false; } }); panel.append(form);
  }
  const scrollTop = $('#task-detail').scrollTop; $('#task-detail').replaceChildren(panel); $('#task-detail').scrollTop = scrollTop;
}

function renderProjects() {
  const query = $('#project-search').value.toLowerCase();
  const nodes = state.library.projects.filter(project => (project.name + project.path).toLowerCase().includes(query)).map(project => {
    const row = el('div', 'project-row'); const content = el('div'); const title = el('h3', '', project.name); title.append(el('span', 'source', project.source)); content.append(title);
    if (project.description) content.append(el('p', '', project.description));
    content.append(el('div', 'project-path', project.path || '尚未绑定工作目录')); if (project.path && !project.exists) content.append(el('p', 'inline-error', '目录暂不可用'));
    const actions = el('div', 'actions');
    if (project.exists) actions.append(button('总控交办', 'button', () => newTask({ cwd: project.path, workflow: 'managed', prompt: '' })), button('以此交办', 'button', () => newTask({ cwd: project.path, prompt: '' })), button('打开目录', 'button subtle', () => openPath(project.path)));
    row.append(content, actions); return row;
  });
  $('#project-list').replaceChildren(...(nodes.length ? nodes : [empty('没有匹配的项目', '本机项目目录和 DSH 历史项目会在这里显示。')]));
}

function renderNotes() {
  const query = $('#note-search').value.trim().toLowerCase();
  if (query !== state.noteQuery) { state.noteQuery = query; state.noteLimit = 100; }
  const matching = state.library.notes.filter(note => (note.title + note.folder).toLowerCase().includes(query));
  const rows = matching.slice(0, state.noteLimit || 100).map(note => {
    const row = button('', 'note-row' + (state.noteId === note.id ? ' selected' : ''), () => selectNote(note.id));
    row.append(el('span', 'row-title', note.title), el('span', 'row-project', note.source + (note.readonly ? ' · 只读' : '') + (note.folder ? ' · ' + note.folder : ''))); return row;
  });
  if (matching.length > rows.length) rows.push(button('显示更多 · 已显示 ' + rows.length + ' / ' + matching.length, 'button note-more', () => { state.noteLimit = (state.noteLimit || 100) + 100; renderNotes(); }));
  $('#note-list').replaceChildren(...(rows.length ? rows : [empty('还没有资料', '新建一份资料，或读取已有的 DSH 历史。')]));
}
async function selectNote(id) {
  state.noteId = id; localStorage.setItem('workbench-note-id', id); state.noteEditing = false; renderNotes();
  try {
    const note = await api('/api/workbench/note?id=' + encodeURIComponent(id));
    if (state.noteId !== id) return;
    const panel = el('div', 'detail-inner entrance'); panel.append(el('p', 'source-kind', note.readonly ? 'DSH 历史资料 · 只读' : '工作台资料'), el('h2', 'detail-heading', note.title), el('p', 'detail-sub', note.source + ' · ' + stamp(note.updatedAt)));
    const actions = el('div', 'detail-actions');
    actions.append(button('附到新交办', 'button', () => newTask({ prompt: '请根据以下资料完成：\n\n【' + note.title + '】\n' + note.content.slice(0, 17000) })));
    if (note.readonly) actions.append(button('另存为工作台资料', 'button subtle', () => editNote({ title: note.title, content: note.content })));
    else actions.append(button('编辑资料', 'button subtle', () => editNote(note)), button('打开文件', 'button subtle', () => openPath(note.path)));
    panel.append(actions, markdown(note.content)); $('#note-detail').replaceChildren(panel);
  } catch (error) { toast(error.message, true); }
}
function editNote(note = {}) {
  state.noteEditing = true; if (!note.id) state.noteId = null;
  const panel = el('div', 'detail-inner entrance'); panel.append(el('p', 'source-kind', note.id ? '编辑资料' : '新建资料'));
  const form = el('form'); const title = input('text', '资料标题', note.title || ''); title.placeholder = '资料标题'; title.required = true; title.maxLength = 120; title.className = 'note-title-input';
  const content = el('textarea', 'note-editor'); content.setAttribute('aria-label', '资料正文'); content.placeholder = '写下资料正文，支持 Markdown。'; content.value = note.content || ''; content.required = true; content.maxLength = 100000;
  const error = el('p', 'inline-error'); error.setAttribute('role', 'alert'); const line = el('div', 'submit-line'); const submit = el('button', 'primary', '保存资料'); submit.type = 'submit'; line.append(el('span', 'muted', '保存为本机 Markdown 文件'), submit); form.append(title, content, error, line);
  form.addEventListener('submit', async event => { event.preventDefault(); submit.disabled = true; error.textContent = ''; try { const saved = await api('/api/workbench/notes', { ...(note.id ? { id: note.id } : {}), title: title.value, content: content.value }); await refreshLibrary(true); await selectNote(saved.id); toast('资料已保存并重新读取'); } catch (failure) { error.textContent = failure.message; submit.disabled = false; } }); panel.append(form); $('#note-detail').replaceChildren(panel); title.focus();
}

function renderHarnesses() {
  if (!state.data) return;
  const kernel = state.data.kernel; const content = el('div'); const orchestrator = state.data.orchestrator;
  const manager = el('section', 'settings-section');
  manager.append(el('h3', '', '总控 · DeepSeek 工作台'), el('p', '', 'Codex 或 Antigravity 以文档派工并独立验收；返工沿用同一工作台会话。'));
  manager.append(el('p', '', (orchestrator.codexAvailable ? 'Codex 已发现' : '未发现 Codex 命令') + ' · ' + (orchestrator.available ? '总控程序已找到' : '未找到总控程序') + ' · ' + (orchestrator.bridge === 'running' ? '工作台桥接已启动' : '工作台桥接未启动')));
  const antigravity = orchestrator.antigravity ?? {};
  manager.append(el('p', '', (antigravity.appPath ? 'Antigravity 桌面版已发现' : '未发现 Antigravity 桌面版') + ' · ' + (antigravity.cliAvailable ? 'agy CLI 已发现' : '未发现 agy CLI')));
  if (antigravity.appPath) manager.append(el('div', 'project-path', antigravity.appPath));
  if (antigravity.cliPath) manager.append(el('div', 'project-path', antigravity.cliPath));
  if (!antigravity.cliAvailable) {
    const link = el('a', 'text-button', '查看 Antigravity CLI 官方安装说明'); link.href = 'https://antigravity.google/docs/getting-started'; link.target = '_blank'; link.rel = 'noopener noreferrer';
    manager.append(el('p', '', '桌面版与 agy 是不同入口；Jws 自动调用需要 agy CLI。'), link);
  }
  if (orchestrator.bridge !== 'running') {
    const ps = value => "'" + String(value).replaceAll("'", "''") + "'";
    manager.append(el('p', '', '先关闭原 DeepSeek 工作台，再在 PowerShell 中运行：'));
    manager.append(el('pre', 'instruction', 'Set-Location ' + ps(kernel.root) + '\npnpm dsh web --patch ' + ps(orchestrator.root + '/workbench.patch.yml')));
    manager.append(el('p', 'field-note', '桥接状态只表示进程已启动，模型账号与网络仍需在工作台中确认。'));
  }
  content.append(manager);
  const core = el('div', 'core-card'); core.append(el('span', 'core-monogram', 'DSH'));
  const info = el('div'); info.append(el('h3', '', 'DeepSeek Harness'), el('p', '', '调度内核 · ' + (kernel.version || '版本不可读')), el('span', 'status ' + (kernel.available ? 'completed' : 'failed'), kernel.available ? '构建可用' : '需要配置'), el('div', 'project-path', kernel.root)); core.append(info); content.append(core);
  const table = el('table', 'harness-table'); const head = el('thead'); const tr = el('tr'); ['执行工具', '检测状态', '本机入口'].forEach(label => tr.append(el('th', '', label))); head.append(tr); table.append(head);
  const body = el('tbody');
  for (const harness of state.data.harnesses) { const row = el('tr'); const name = el('td', '', harness.name); name.append(el('small', '', harness.description)); const status = el('td'); status.append(el('span', 'status ' + (harness.available ? 'completed' : ''), harness.available ? '已发现' : '未发现')); const path = el('td'); path.append(el('span', 'project-path', harness.path || '安装并加入 PATH 后可重新检测')); row.append(name, status, path); body.append(row); }
  table.append(body); content.append(table, el('p', 'harness-note', '已发现表示本机存在可调用入口。执行时使用各工具已有的登录与权限配置；需要人工授权、登录失效或版本不兼容时，原因会留在交办记录中。'));
  const projects = state.library.projects.filter(row => /harness/i.test(row.name) && row.path !== kernel.root);
  if (projects.length) { content.append(el('h3', 'section-label', '本机 Harness 项目')); for (const project of projects) { const row = el('div', 'project-row'); const label = el('div'); label.append(el('h3', '', project.name), el('div', 'project-path', project.path), el('p', '', '选择工作目录后，由 DSH 按项目说明处理。')); row.append(label, button('以此交办', 'button', () => newTask({ cwd: project.path, prompt: '' }))); content.append(row); } }
  $('#harness-content').replaceChildren(content);
}

async function refreshSources() {
  try {
    const query = $('#source-search').value.trim();
    const result = await api('/api/items?limit=80' + (query ? '&q=' + encodeURIComponent(query) : ''));
    state.sources = result.items; $('#source-count').textContent = String(result.total ?? result.items.length);
    const nodes = result.items.map(source => { const row = button('', 'note-row' + (state.sourceId === source.id ? ' selected' : ''), () => selectSource(source.id)); row.append(el('span', 'row-title', source.title || source.ai?.title || source.text?.slice(0, 45) || '采集记录'), el('span', 'row-project', (source.app || source.source || '本机采集') + ' · ' + stamp(source.createdAt))); return row; });
    $('#source-list').replaceChildren(...(nodes.length ? nodes : [empty('收集箱暂时为空', '手机采集、分享、通知和事项记录会保留在这里。')]));
    if (!state.sourceId) $('#source-detail').replaceChildren(empty('从原始信息开始', '选择一条记录核对原文，再交给 DSH 跟进。', true));
  } catch (error) { $('#source-list').replaceChildren(empty('收集服务暂不可用', error.message)); }
}
async function selectSource(id) {
  state.sourceId = id; void refreshSources();
  try {
    const source = await api('/api/items/' + encodeURIComponent(id)); if (state.sourceId !== id) return;
    const panel = el('div', 'detail-inner entrance'); panel.append(el('p', 'source-kind', '采集原文'), el('h2', 'detail-heading', source.title || source.ai?.title || '采集记录'), el('p', 'detail-sub', (source.app || source.source || '本机采集') + ' · ' + stamp(source.createdAt)));
    const actions = el('div', 'detail-actions'); actions.append(button('交给 DSH 跟进', 'button', () => newTask({ prompt: '请根据这条采集记录跟进：\n\n' + (source.text || source.summary || '').slice(0, 17000) + (source.url ? '\n来源：' + source.url : '') }))); panel.append(actions, el('div', 'note-body', source.text || source.summary || '该条记录没有可读取的文本。'));
    if (source.url) { try { const url = new URL(source.url); if (['http:', 'https:'].includes(url.protocol)) { const link = el('a', 'text-button', '打开原文链接'); link.href = url.href; link.target = '_blank'; link.rel = 'noopener noreferrer'; panel.append(link); } } catch { /* Invalid source URLs stay in the source text. */ } }
    $('#source-detail').replaceChildren(panel);
  } catch (error) { toast(error.message, true); }
}

function renderSettings() {
  if (!state.data || state.settingsDirty || $('#settings-form')?.contains(document.activeElement)) return;
  const settings = state.data.settings, container = el('div'); const form = el('form', 'settings-section'); form.id = 'settings-form'; form.append(el('h3', '', 'DeepSeek Harness 内核'));
  const grid = el('div', 'form-grid'); const root = input('text', 'DSH 源码目录', settings.kernelRoot); const path = el('div', 'path-field'); path.append(root, button('选择目录', 'button', () => pickDirectory(root))); grid.append(field('DSH 源码目录 · 使用该目录的现有构建', path, true));
  const model = input('text', '模型名称', settings.model), provider = input('text', '模型提供方', settings.provider);
  const tokens = input('number', '每次模型请求输出上限', settings.maxTokens); tokens.min = '1024'; tokens.max = '32768'; tokens.step = '1024';
  const timeout = input('number', '每项任务时限分钟', settings.timeoutMinutes); timeout.min = '1'; timeout.max = '120';
  grid.append(field('模型提供方', provider), field('模型名称', model), field('每次模型请求输出上限 · tokens', tokens), field('每项交办时限 · 分钟', timeout)); form.append(grid);
  form.append(el('p', '', '凭据沿用 DSH 目录的 .env 或当前进程环境，密钥不会显示在页面中。'));
  const error = el('p', 'inline-error'); error.setAttribute('role', 'alert'); const buttons = el('div', 'detail-actions'); const save = el('button', 'button', '保存设置'); save.type = 'submit';
  const check = button('检查 DSH 连接', 'button subtle', async () => { check.disabled = true; check.textContent = '正在握手…'; error.textContent = ''; try { const response = await api('/api/workbench/check', {}); error.textContent = ''; toast(response.message); state.kernelChecked = true; $('#kernel-state').textContent = 'DSH 连接已通过'; } catch (failure) { error.textContent = failure.message; } finally { check.disabled = false; check.textContent = '检查 DSH 连接'; } }); buttons.append(save, check); form.append(buttons, error);
  const credential = el('p', 'settings-status', state.data.kernel.credentials ? '已检测到 DeepSeek 凭据 · 连接检查只进行 SDK 握手' : '未检测到 DeepSeek 环境凭据 · 可在原 DSH 环境中配置后再检查'); form.append(credential);
  form.addEventListener('input', () => { state.settingsDirty = true; });
  form.addEventListener('submit', async event => { event.preventDefault(); save.disabled = true; error.textContent = ''; try { await api('/api/workbench/settings', { kernelRoot: root.value, provider: provider.value, model: model.value, maxTokens: Number(tokens.value), timeoutMinutes: Number(timeout.value) }); state.settingsDirty = false; await refresh(); toast('内核设置已保存'); } catch (failure) { error.textContent = failure.message; } finally { save.disabled = false; } });
  const data = el('section', 'settings-section'); data.append(el('h3', '', '数据与后台运行'), el('p', 'project-path', state.data.dataDir), button('打开工作台数据目录', 'text-button', () => openPath(state.data.dataDir)), el('p', '', '关闭窗口后留在系统托盘，自动计划继续运行。选择托盘中的「退出工作台」后，执行和调度停止；再次打开时会标出中断的轮次。'), el('p', '', '电脑休眠或工作台退出期间不会执行。恢复后，错过的周期合并为一轮，避免集中补跑。DSH 历史资料通过只读方式接入。'));
  if (state.data.runtimeBlocked) {
    data.append(el('p', 'inline-error', state.data.runtimeBlocked.message), button('核对完成，恢复调度', 'button', async () => { try { await api('/api/workbench/recover', {}); await refresh(); toast('已恢复本机调度'); } catch (failure) { toast(failure.message, true); } }));
  }
  container.append(form, data); $('#settings-content').replaceChildren(container);
}

async function refreshLibrary(force = false) {
  try { state.library = await api('/api/workbench/library' + (force ? '?refresh=1' : '')); if (state.view === 'projects') renderProjects(); if (state.view === 'notes') renderNotes(); if (state.library.error) toast(state.library.error, true); }
  catch (error) { toast('项目与资料读取失败：' + error.message, true); }
}
async function refresh(forceDetail = false) {
  if (state.refreshing) return;
  state.refreshing = true;
  try {
    state.data = await api('/api/workbench'); state.connected = true;
    if (state.data.runtimeBlocked) { $('#connection-error').textContent = state.data.runtimeBlocked.message; $('#connection-error').classList.remove('hidden'); }
    else $('#connection-error').classList.add('hidden');
    $('#kernel-dot').className = 'dot ' + (state.data.kernel.available ? 'ready' : 'error');
    $('#kernel-state').textContent = state.kernelChecked ? 'DSH 连接已通过' : state.data.kernel.available ? 'DSH 内核已定位' : 'DSH 内核待配置';
    $('#kernel-model').textContent = state.data.settings.model;
    $('#background-status').textContent = state.data.stats.running ? state.data.stats.running + ' 项执行中' + (state.data.stats.queued ? ' · ' + state.data.stats.queued + ' 项排队' : '') : state.data.stats.scheduled ? state.data.stats.scheduled + ' 项自动计划' : '本机待命';
    $('#active-count').textContent = state.data.stats.running + state.data.stats.queued || '';
    if (window.workbenchDesktop) window.workbenchDesktop.setBadge(state.data.stats.running + state.data.stats.queued);
    renderTaskList();
    if (state.selected && !state.compose) await refreshDetail(forceDetail);
    if (state.view === 'harnesses') renderHarnesses();
    if (state.view === 'settings') renderSettings();
  } catch (error) {
    state.connected = false; $('#connection-error').textContent = '工作台连接中断，当前输入已保留。' + error.message; $('#connection-error').classList.remove('hidden'); $('#kernel-dot').className = 'dot error'; $('#kernel-state').textContent = '连接中断';
  } finally { state.refreshing = false; }
}

document.querySelectorAll('[data-view]').forEach(node => node.addEventListener('click', () => switchPage(node.dataset.view)));
document.querySelectorAll('[data-filter]').forEach(node => node.addEventListener('click', () => { state.filter = node.dataset.filter; document.querySelectorAll('[data-filter]').forEach(button => button.classList.toggle('selected', button === node)); renderTaskList(); }));
$('#new-task').addEventListener('click', () => newTask());
$('#task-search').addEventListener('input', renderTaskList); $('#project-search').addEventListener('input', renderProjects); $('#note-search').addEventListener('input', renderNotes);
$('#new-note').addEventListener('click', () => editNote());
$('#rescan').addEventListener('click', async () => { await Promise.all([refresh(), refreshLibrary(true)]); toast('本机 Harness 已重新检测'); });
$('#refresh').addEventListener('click', async () => { await refresh(true); await refreshLibrary(true); if (state.view === 'inbox') await refreshSources(); toast('工作台已刷新'); });
let sourceTimer; $('#source-search').addEventListener('input', () => { clearTimeout(sourceTimer); sourceTimer = setTimeout(refreshSources, 300); });
document.addEventListener('keydown', event => { if (event.ctrlKey && event.key.toLowerCase() === 'n') { event.preventDefault(); newTask(); $('#task-prompt')?.focus(); } });
window.addEventListener('focus', () => { void refresh(); });

async function boot() {
  const savedView = localStorage.getItem('workbench-view');
  await refresh(); await refreshLibrary();
  if (state.data?.tasks.some(task => !task.archived && ['failed', 'interrupted', 'needs_attention'].includes(task.latestRun?.status))) {
    state.filter = 'attention'; document.querySelectorAll('[data-filter]').forEach(button => button.classList.toggle('selected', button.dataset.filter === state.filter));
  }
  const selected = localStorage.getItem('workbench-selected');
  if (selected && state.data?.tasks.some(task => task.id === selected && !task.archived)) await selectTask(selected);
  else newTask();
  if (savedView && PAGES[savedView]) switchPage(savedView);
  const savedNote = localStorage.getItem('workbench-note-id');
  if (savedView === 'notes' && savedNote && state.library.notes.some(note => note.id === savedNote)) await selectNote(savedNote);
  setInterval(() => { if (!document.hidden) void refresh(); }, 3000);
}
void boot();
