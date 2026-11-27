import { existsSync, readFileSync, mkdirSync, statSync, realpathSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { basename, join, resolve, isAbsolute } from 'node:path';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { WorkbenchState, id, atomicWrite } from './state.mjs';
import { inspectKernel, createKernel, taskPrompt } from './kernel.mjs';
import { discoverHarnesses } from './harnesses.mjs';
import { legacyLibrary, localProjects, mergeProjects } from './library.mjs';
import { inspectOrchestrator, managedJob, projectInside, runManager } from './orchestrator.mjs';
import { gate, mayPush, plan, progress, route, triage } from './architecture.mjs';

const ACTIVE = new Set(['queued', 'running', 'cancelling']);
const HARNESS_IDS = ['codex', 'claude', 'gemini', 'opencode'];
export class WorkbenchError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
function object(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new WorkbenchError(400, '请提供 JSON 对象');
  return value;
}
function text(value, name, max) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max) throw new WorkbenchError(400, name + '需为 1–' + max + ' 字');
  return value.trim();
}
function directory(value) {
  if (typeof value !== 'string' || !isAbsolute(value)) throw new WorkbenchError(400, '请选择绝对路径的工作目录');
  try { if (!statSync(value).isDirectory()) throw new Error(); return realpathSync.native(value); }
  catch { throw new WorkbenchError(400, '工作目录不存在'); }
}
function safeError(error) {
  return String(error?.message ?? error).replace(/sk-[\w-]{8,}/gi, '[已隐藏密钥]').replace(/(Bearer\s+)[^\s"']+/gi, '$1[已隐藏]').replace(/((?:API_KEY|TOKEN|SECRET)\s*[=:]\s*)[^\s"']+/gi, '$1[已隐藏]').slice(0, 1800);
}
function inputDocument(value) {
  if (value == null) return null;
  const row = object(value);
  if (typeof row.name !== 'string' || !row.name.trim() || row.name.length > 200 || /[\\/\x00-\x1f]/.test(row.name)) throw new WorkbenchError(400, '需求文档名称无效');
  if (typeof row.content !== 'string' || !row.content.trim() || row.content.length > 100000) throw new WorkbenchError(400, '需求文档应包含 1–100000 字的可读取文字');
  return { name: row.name, content: row.content };
}

/** Durable admission and scheduling; the user's DSH runtime owns actual task execution. */
export class WorkbenchService {
  constructor({ root, dataDir, clock = Date.now, kernelFactory = createKernel, legacyHome = homedir() + '/.dsh', orchestratorRoot = resolve(root, '..', 'luyou'), projectsBoundary = resolve(root, '..'), managerRunner, orchestratorInspector = inspectOrchestrator }) {
    this.root = resolve(root); this.dataDir = resolve(dataDir); this.clock = clock; this.kernelFactory = kernelFactory; this.legacyHome = legacyHome;
    mkdirSync(this.dataDir, { recursive: true });
    this.settingsFile = join(this.dataDir, 'settings.json');
    const defaults = { kernelRoot: resolve(root, '..', 'deepseek-harness'), projectsRoot: resolve(root, '..'), provider: 'deepseek-official', model: 'deepseek-v4-flash', maxTokens: 8192, timeoutMinutes: 15 };
    this.settings = existsSync(this.settingsFile) ? { ...defaults, ...JSON.parse(readFileSync(this.settingsFile, 'utf8')) } : defaults;
    this.store = new WorkbenchState(join(this.dataDir, 'state.json'));
    this.orchestratorRoot = resolve(orchestratorRoot); this.projectsBoundary = resolve(projectsBoundary);
    this.managerRunner = managerRunner; this.orchestratorInspector = orchestratorInspector;
    this.paths = { kernelHome: join(this.dataDir, 'kernel-home'), patch: join(this.dataDir, 'workbench.cordis.patch.yml') };
    atomicWrite(this.paths.patch, '- insert:\n    - id: personal-workbench-harnesses\n      name: ' + JSON.stringify(join(root, 'desktop/core/kernel-plugin.mjs').replaceAll('\\', '/')) + '\n');
    this.running = new Map(); this.ticking = false; this.stopped = false; this.checking = false; this.lastError = null;
    this.libraryCache = null; this.libraryReadAt = 0; this.listeners = new Set();
    const outstanding = this.state.runs.find(run => run.status === 'interrupted' && run.managedJobId && ['queued', 'running'].includes(managedJob(this.orchestratorRoot, run.managedJobId)?.state));
    if (outstanding) {
      this.state.runtimeBlocked = { at: this.clock(), runId: outstanding.id, message: '上次总控中断，但 DeepSeek 工作台任务可能仍在运行。请先在工作台核对会话，再恢复调度。' };
      this.store.save();
    }
  }

  start() {
    this.stopped = false;
    if (!this.timer) this.timer = setInterval(() => { void this.tick().catch(error => { this.lastError = safeError(error); }); }, 1000);
    void this.tick().catch(error => { this.lastError = safeError(error); });
  }
  async stop() {
    this.stopped = true; clearInterval(this.timer); this.timer = null;
    for (const control of this.running.values()) { control.reason = 'interrupted'; control.abort?.abort(); void control.kernel?.close().catch(() => {}); }
    await Promise.allSettled([...this.running.values()].map(control => control.done));
  }
  changed() { for (const listener of this.listeners) { try { listener(); } catch { /* A disconnected observer owns no task state. */ } } }
  persist() { this.store.save(); this.changed(); }
  get state() { return this.store.value; }
  adapters() { return discoverHarnesses().map(({ launch, packages, args, ...row }) => row); }
  status() {
    const summary = run => { if (!run) return null; const { prompt, output, messages, events, ...rest } = run; return { ...rest, latestEvent: events.at(-1) ?? null }; };
    const tasks = [...this.state.tasks].sort((a, b) => b.createdAt - a.createdAt).map(task => ({ ...task, inputDocument: task.inputDocument ? { name: task.inputDocument.name } : null, latestRun: summary([...this.state.runs].reverse().find(run => run.taskId === task.id)) }));
    return {
      version: '0.1.0', kernel: inspectKernel(this.settings.kernelRoot), harnesses: this.adapters(), orchestrator: this.orchestratorInspector(this.orchestratorRoot), settings: this.settings,
      tasks, runs: this.state.runs.slice(-60).reverse().map(run => ({ ...summary(run), chain: this.chainOf(run) })),
      notes: this.state.notes.map(({ content, ...note }) => note),
      stats: { running: this.state.runs.filter(run => ['running', 'cancelling'].includes(run.status)).length, queued: this.state.runs.filter(run => run.status === 'queued').length, scheduled: this.state.tasks.filter(task => task.schedule.kind !== 'manual' && !task.paused && task.nextRunAt).length, returned: this.state.runs.filter(run => run.status === 'completed').length },
      dataDir: this.dataDir, workspaceRoot: this.root, lastError: this.lastError, runtimeBlocked: this.state.runtimeBlocked ?? null, now: this.clock()
    };
  }
  saveSettings(value) {
    const row = object(value);
    if (this.running.size || this.checking) throw new WorkbenchError(409, '任务执行或连接检查期间不能更换内核设置');
    const next = { ...this.settings };
    if (row.kernelRoot !== undefined) {
      next.kernelRoot = directory(row.kernelRoot);
      if (!inspectKernel(next.kernelRoot).available) throw new WorkbenchError(400, '这个目录缺少 DSH CLI、SDK 或工具构建产物');
    }
    if (row.projectsRoot !== undefined) next.projectsRoot = directory(row.projectsRoot);
    for (const field of ['provider', 'model']) if (row[field] !== undefined) next[field] = text(row[field], field === 'model' ? '模型名称' : '提供方', 100);
    for (const [field, min, max] of [['maxTokens', 1024, 32768], ['timeoutMinutes', 1, 120]]) if (row[field] !== undefined) {
      if (!Number.isInteger(row[field]) || row[field] < min || row[field] > max) throw new WorkbenchError(400, field + '超出可用范围');
      next[field] = row[field];
    }
    atomicWrite(this.settingsFile, next); this.settings = next; this.libraryCache = null; this.changed(); return next;
  }
  schedule(value) {
    const row = object(value ?? { kind: 'manual' });
    if (!['manual', 'once', 'interval'].includes(row.kind)) throw new WorkbenchError(400, '请选择执行方式');
    if (row.kind === 'manual') return { kind: 'manual' };
    if (row.kind === 'once') {
      if (!Number.isSafeInteger(row.at) || row.at <= this.clock()) throw new WorkbenchError(400, '指定时间需要晚于当前时间');
      return { kind: 'once', at: row.at };
    }
    if (!Number.isInteger(row.minutes) || row.minutes < 5 || row.minutes > 10080) throw new WorkbenchError(400, '周期需为 5–10080 分钟');
    if (row.at !== undefined && (!Number.isSafeInteger(row.at) || row.at <= this.clock())) throw new WorkbenchError(400, '首次执行时间需要晚于当前时间');
    return { kind: 'interval', minutes: row.minutes, at: row.at ?? this.clock() + row.minutes * 60000 };
  }
  validateManaged(cwd, schedule, manager = 'codex') {
    if (schedule && schedule.kind !== 'manual') throw new WorkbenchError(400, '总控任务目前只支持即时交办');
    if (!projectInside(this.projectsBoundary, cwd)) throw new WorkbenchError(400, '总控任务的项目必须位于 ' + this.projectsBoundary + ' 下');
    const status = this.orchestratorInspector(this.orchestratorRoot);
    if (!status.available) throw new WorkbenchError(503, '没有找到个人总控程序：' + this.orchestratorRoot);
    if (manager === 'codex' && !status.codexAvailable) throw new WorkbenchError(503, '没有发现 Codex 命令，请检查安装和登录');
    if (manager === 'antigravity' && !status.antigravity?.cliAvailable) throw new WorkbenchError(503, '已安装的 Antigravity 桌面版不能直接作为 CLI 调用；请先安装并登录官方 agy 命令');
    if (status.bridge !== 'running') throw new WorkbenchError(503, 'DeepSeek 工作台桥接尚未启动，请在 Harness 页面查看启动方法');
  }
  createTask(value) {
    const row = object(value);
    if (this.state.tasks.filter(task => !task.archived).length >= 500) throw new WorkbenchError(409, '已有 500 条交办，请先归档不再使用的任务');
    const document = inputDocument(row.inputDocument);
    const prompt = row.prompt?.trim() ? text(row.prompt, '交办内容', 20000) : document ? '根据需求文档完成任务' : text(row.prompt, '交办内容', 20000);
    const cwd = directory(row.cwd ?? this.root);
    const schedule = this.schedule(row.schedule);
    // 分级决定链路：不给级别时按文本和项目环境自动判断，给了就照办。
    const explicitWorkflow = row.workflow;
    const triaged = explicitWorkflow && row.level === undefined
      ? { level: explicitWorkflow === 'dsh' ? 'simple' : 'complex', reasons: [{ weight: 0, text: '按你选的流程' }] }
      : triage({ level: row.level, title: row.title, prompt, document: document?.content, push: row.push, gitProject: this.isGitProject(cwd), schedule: row.schedule });
    let level = triaged.level;
    const availability = this.availability();
    let chainRoute = route(level, availability);
    let workflow = explicitWorkflow ?? chainRoute.workflow;
    let manager = row.manager ?? (explicitWorkflow ? 'codex' : chainRoute.manager);
    if (!['dsh', 'managed'].includes(workflow)) throw new WorkbenchError(400, '不支持这个交办流程');
    if (!['codex', 'antigravity'].includes(manager)) throw new WorkbenchError(400, '不支持这个总控工具');
    if (workflow === 'managed') {
      try { this.validateManaged(cwd, row.schedule, manager); }
      catch (error) {
        // 自动判定成复杂任务、但本机总控跑不起来时，退回简单链路并把原因留在任务上。
        if (explicitWorkflow || row.manager) throw error;
        level = 'simple'; chainRoute = route(level, availability); workflow = 'dsh'; manager = chainRoute.manager;
        triaged.reasons.unshift({ weight: 0, text: '总控链路不可用，先按简单任务处理' });
      }
    }
    const execution = explicitWorkflow ? 'single' : 'staged';
    const push = workflow === 'managed' && mayPush(level, row.push === true);
    const target = row.target ?? 'auto';
    if (!['auto', ...HARNESS_IDS].includes(target)) throw new WorkbenchError(400, '不支持这个执行工具');
    const available = this.adapters().filter(adapter => adapter.available).map(adapter => adapter.id);
    if (target !== 'auto' && !available.includes(target)) throw new WorkbenchError(400, '本机尚未发现所选 Harness，请先安装并登录');
    const allowedHarnesses = row.allowedHarnesses === undefined ? available : row.allowedHarnesses;
    if (!Array.isArray(allowedHarnesses) || allowedHarnesses.some(value => !HARNESS_IDS.includes(value))) throw new WorkbenchError(400, '委派工具清单不正确');
    if (target !== 'auto' && !allowedHarnesses.includes(target)) throw new WorkbenchError(400, '指定工具需要在本次允许的委派清单中');
    const task = { id: id(), title: row.title ? text(row.title, '任务名称', 120) : (document && prompt === '根据需求文档完成任务' ? document.name : prompt.split('\n')[0].slice(0, 55)), prompt, cwd, workflow, manager, level, execution, triage: triaged.reasons, chain: plan(level, availability), inputDocument: document, push, target, allowedHarnesses: [...new Set(allowedHarnesses)], schedule, nextRunAt: schedule.at ?? null, paused: false, createdAt: this.clock(), archived: false };
    this.state.tasks.push(task);
    let run = null;
    if (row.runNow === true || schedule.kind === 'manual') run = this.enqueue(task);
    this.persist(); void this.tick(); return { task, run };
  }
  enqueue(task, prompt = task.prompt, followup = false) {
    if (this.state.runs.some(run => run.taskId === task.id && ACTIVE.has(run.status))) throw new WorkbenchError(409, '这项交办已在排队或执行');
    const runId = id();
    const previous = [...this.state.runs].reverse().find(run => run.taskId === task.id);
    const run = { id: runId, taskId: task.id, title: task.title, prompt, followup, sessionId: followup && previous ? previous.sessionId : 'workbench-' + runId, status: 'queued', createdAt: this.clock(), startedAt: null, finishedAt: null, output: '', error: null, events: [], messages: [], artifact: null };
    if (task.workflow === 'managed') run.managedJobId = followup && previous?.managedJobId ? previous.managedJobId : randomUUID();
    this.state.runs.push(run); return run;
  }
  task(idValue) {
    const task = this.state.tasks.find(value => value.id === idValue);
    if (!task) throw new WorkbenchError(404, '这项交办不存在'); return task;
  }
  detail(idValue) { const task = this.task(idValue); return { task: { ...task, chain: task.chain ?? plan(task.level ?? 'simple') }, runs: this.state.runs.filter(run => run.taskId === task.id).reverse().map(run => ({ ...run, chain: this.chainOf(run) })) }; }
  /** 链路的进度和闸门都从桥接任务现场推导，重启后也不会说谎。 */
  chainOf(run) {
    const task = this.state.tasks.find(row => row.id === run?.taskId);
    const level = task?.level ?? (task?.workflow === 'managed' ? 'complex' : 'simple');
    const job = run?.managedJobId ? managedJob(this.orchestratorRoot, run.managedJobId) : null;
    const runState = run?.status === 'completed' ? 'completed' : run?.status === 'running' ? 'running' : ['needs_attention', 'failed', 'cancelled'].includes(run?.status) ? 'failed' : 'queued';
    const chain = progress(level, job ?? { state: runState });
    if (task?.workflow !== 'managed') return { ...chain, gate: { pass: true, waiting: [], verdict: 'pass' } };
    const reviews = job?.reviews ?? (job?.review ? [job.review] : []);
    return { ...chain, gate: gate(level, reviews) };
  }
  availability() {
    const status = this.orchestratorInspector(this.orchestratorRoot);
    return { codex: Boolean(status.codexAvailable), antigravity: Boolean(status.antigravity?.cliAvailable) };
  }
  isGitProject(dir) {
    try { const row = statSync(join(dir, '.git')); return row.isDirectory() || row.isFile(); } catch { return false; }
  }
  act(idValue, value) {
    const task = this.task(idValue), row = object(value);
    if (row.action === 'run') {
      const previous = [...this.state.runs].reverse().find(run => run.taskId === task.id && run.managedJobId);
      const job = previous && managedJob(this.orchestratorRoot, previous.managedJobId);
      if (task.workflow === 'managed' && job && ['queued', 'running', 'awaiting_review', 'reviewing', 'changes_requested', 'blocked'].includes(job.state)) throw new WorkbenchError(409, '原工作台任务尚未完成，请使用补充指令继续处理');
      const run = this.enqueue(task); this.persist(); void this.tick(); return { task, run };
    }
    if (row.action === 'followup') {
      if (!this.state.runs.some(run => run.taskId === task.id)) throw new WorkbenchError(409, '这项计划尚未执行，可以编辑交办内容或立即执行一轮');
      if (task.workflow === 'managed') {
        const previous = [...this.state.runs].reverse().find(run => run.taskId === task.id);
        const job = previous?.managedJobId && managedJob(this.orchestratorRoot, previous.managedJobId);
        if (!job || !['awaiting_review', 'reviewing', 'changes_requested', 'blocked'].includes(job.state)) throw new WorkbenchError(409, '当前工作台任务无法继续，请核对任务状态后新建交办');
      }
      const run = this.enqueue(task, text(row.prompt, '补充指令', 20000), true); this.persist(); void this.tick(); return { task, run };
    }
    if (row.action === 'update') {
      if (this.state.runs.some(run => run.taskId === task.id && ACTIVE.has(run.status))) throw new WorkbenchError(409, '请先停止当前轮次，再编辑交办');
      const document = row.removeDocument === true ? null : row.inputDocument === undefined ? task.inputDocument ?? null : inputDocument(row.inputDocument);
      const prompt = row.prompt?.trim() ? text(row.prompt, '交办内容', 20000) : document ? '根据需求文档完成任务' : text(row.prompt, '交办内容', 20000), cwd = directory(row.cwd);
      const workflow = row.workflow ?? task.workflow ?? 'dsh';
      if (!['dsh', 'managed'].includes(workflow)) throw new WorkbenchError(400, '不支持这个交办流程');
      const manager = row.manager ?? task.manager ?? 'codex';
      if (!['codex', 'antigravity'].includes(manager)) throw new WorkbenchError(400, '不支持这个总控工具');
      if (workflow === 'managed') this.validateManaged(cwd, row.schedule, manager);
      if (!['auto', ...HARNESS_IDS].includes(row.target)) throw new WorkbenchError(400, '不支持这个执行工具');
      if (!Array.isArray(row.allowedHarnesses) || row.allowedHarnesses.some(value => !HARNESS_IDS.includes(value))) throw new WorkbenchError(400, '委派工具清单不正确');
      if (row.target !== 'auto' && (!row.allowedHarnesses.includes(row.target) || !this.adapters().some(adapter => adapter.id === row.target && adapter.available))) throw new WorkbenchError(400, '指定工具尚未安装或未允许委派');
      const schedule = this.schedule(row.schedule);
      const level = row.level === undefined ? (task.level ?? (workflow === 'managed' ? 'complex' : 'simple')) : triage({ level: row.level }).level;
      const chainRoute = route(level, this.availability());
      Object.assign(task, { title: document && prompt === '根据需求文档完成任务' ? document.name : prompt.split('\n')[0].slice(0, 55), prompt, cwd, workflow, manager, level, execution: row.level !== undefined ? 'staged' : (task.execution ?? 'single'), chain: plan(level, this.availability()), inputDocument: document, push: workflow === 'managed' && mayPush(level, row.push === true), target: row.target, allowedHarnesses: [...new Set(row.allowedHarnesses)], schedule, nextRunAt: schedule.at ?? null, updatedAt: this.clock() });
      if (row.level !== undefined) task.triage = [{ weight: 0, text: '你指定了' + plan(level).label }];
      this.persist(); return { task };
    }
    if (row.action === 'pause' || row.action === 'resume') {
      if (task.schedule.kind === 'manual') throw new WorkbenchError(400, '即时交办没有自动计划');
      task.paused = row.action === 'pause';
      if (!task.paused && task.schedule.kind === 'interval' && (!task.nextRunAt || task.nextRunAt < this.clock())) task.nextRunAt = this.clock() + task.schedule.minutes * 60000;
      this.persist(); return { task };
    }
    if (row.action === 'cancel') {
      const run = [...this.state.runs].reverse().find(value => value.taskId === task.id && ACTIVE.has(value.status));
      if (!run) throw new WorkbenchError(409, '这项交办没有正在执行的轮次');
      if (run.status === 'queued') { run.status = 'cancelled'; run.finishedAt = this.clock(); }
      else {
        run.status = 'cancelling';
        const control = this.running.get(run.id);
        if (control) { control.reason = 'cancelled'; control.abort?.abort(); void control.kernel?.close().catch(error => { this.lastError = safeError(error); }); }
      }
      this.persist(); return { task, run };
    }
    if (row.action === 'archive') {
      if (this.state.runs.some(run => run.taskId === task.id && ACTIVE.has(run.status))) throw new WorkbenchError(409, '请先停止正在执行的任务');
      task.archived = true; task.paused = true; this.persist(); return { task };
    }
    throw new WorkbenchError(400, '不支持这个操作');
  }
  async tick() {
    if (this.ticking || this.stopped || this.checking) return;
    this.ticking = true;
    try {
      // The workbench may finish after Codex has stopped. Keep the latest linked
      // run current, including while automatic scheduling is blocked.
      const seen = new Set();
      for (const previous of [...this.state.runs].reverse()) {
        if (!previous.managedJobId || seen.has(previous.managedJobId)) continue;
        seen.add(previous.managedJobId);
        if (!ACTIVE.has(previous.status)) { try { this.syncManaged(previous); } catch (error) { this.lastError = safeError(error); } }
      }
      if (this.state.runtimeBlocked) return;
      let changed = false;
      const now = this.clock();
      for (const task of this.state.tasks) {
        if (task.archived || task.paused || !task.nextRunAt || task.nextRunAt > now) continue;
        if (!this.state.runs.some(run => run.taskId === task.id && ACTIVE.has(run.status))) this.enqueue(task);
        // Missed intervals coalesce into one execution; busy tasks never build a replay backlog.
        if (task.schedule.kind === 'interval') task.nextRunAt += (Math.floor((now - task.nextRunAt) / (task.schedule.minutes * 60000)) + 1) * task.schedule.minutes * 60000;
        else task.nextRunAt = null;
        changed = true;
      }
      if (changed) this.persist();
      // A single root runtime also prevents concurrent writers in the same workspace.
      if (!this.running.size) {
        const run = this.state.runs.find(value => value.status === 'queued');
        if (run) {
          const control = { kernel: null, reason: null, done: null };
          this.running.set(run.id, control);
          control.done = this.execute(run, control).finally(() => { this.running.delete(run.id); this.changed(); });
          void control.done.catch(error => { this.lastError = safeError(error); });
        }
      }
    } finally { this.ticking = false; }
  }
  notification(run, notification) {
    if (notification.method === 'subagent.started') {
      run.events.push({ at: this.clock(), kind: 'delegated', text: 'DSH 启动子智能体', sessionId: notification.params.childSessionId });
    } else if (notification.method === 'subagent.finished') {
      run.events.push({ at: this.clock(), kind: 'returned', text: '子智能体交回 · ' + notification.params.status });
    } else if (notification.method === 'session.event') {
      const event = notification.params.event;
      if (event.type === 'tool/call') {
        const data = event.data;
        let label = data.name;
        if (data.name === 'workbench_delegate') { try { label = '委派给 ' + JSON.parse(data.arguments).harness; } catch { /* Preserve the actual tool name for malformed calls. */ } }
        run.events.push({ at: this.clock(), kind: 'tool', text: label, callId: data.callId });
      } else if (event.type === 'tool/result') {
        const call = [...run.events].reverse().find(value => value.callId === event.data.message?.toolCallId || value.callId === event.data.callId);
        if (call) {
          call.outcome = event.data.message?.isError ? 'failed' : 'returned';
          if (call.text.startsWith('委派给 ')) {
            try {
              const result = JSON.parse(event.data.message.content.filter(block => block.type === 'text').map(block => block.text).join(''));
              call.exitCode = result.exitCode;
              if (result.exitCode !== 0) call.outcome = 'failed';
            } catch { /* Non-JSON failures remain a failed tool outcome rather than a successful delegation. */ }
          }
        }
      } else if (event.type === 'assistant/message') {
        const output = event.data.message.content.filter(block => block.type === 'text').map(block => block.text).join('');
        if (output) run.messages.push({ sessionId: notification.params.sessionId, text: output.slice(-24000), at: this.clock() });
      }
    }
    run.events = run.events.slice(-100); run.messages = run.messages.slice(-12);
    if (!run.lastSavedAt || this.clock() - run.lastSavedAt > 700) { run.lastSavedAt = this.clock(); this.persist(); }
  }
  async execute(run, control) {
    const task = this.task(run.taskId);
    if (task.workflow === 'managed') return this.executeManaged(task, run, control);
    run.status = 'running'; run.startedAt = this.clock(); this.persist();
    const timeout = setTimeout(() => { control.reason = 'timedout'; void control.kernel?.close().catch(() => {}); }, this.settings.timeoutMinutes * 60000);
    try {
      control.kernel = await this.kernelFactory(this.settings, this.paths, task);
      if (control.reason) throw new Error('运行已停止');
      await control.kernel.start();
      if (control.reason) throw new Error('运行已停止');
      const result = await control.kernel.run(taskPrompt(task, run), { sessionId: run.sessionId, onNotification: notification => this.notification(run, notification) });
      run.output = String(result.finalResponse ?? '').slice(-64000);
      const reason = result.events?.filter(event => event.type === 'turn/end').at(-1)?.data?.reason?.kind;
      if (reason === 'error') throw new Error('DSH 执行发生错误，请查看保留的过程和会话');
      if (!run.output.trim()) throw new Error('DSH 未返回最终结果，请核对过程后重试');
      run.status = reason && reason !== 'completed' ? 'needs_attention' : 'completed';
      if (run.status === 'needs_attention') run.error = 'DSH 已停止，本轮结束原因：' + reason;
    } catch (error) {
      run.status = control.reason === 'cancelled' ? 'cancelled' : control.reason === 'interrupted' ? 'interrupted' : 'failed';
      run.error = control.reason === 'timedout' ? '超过任务时限，已请求停止 DSH' : control.reason ? '本轮已停止；已产生的工作区变更仍然保留' : safeError(error);
    } finally {
      clearTimeout(timeout);
      try { await control.kernel?.close(); }
      catch (error) {
        run.status = 'needs_attention'; run.error = '无法确认 DSH 已退出：' + safeError(error);
        this.state.runtimeBlocked = { at: this.clock(), runId: run.id, message: '上次 DSH 内核未确认退出，自动调度已停止。请关闭遗留的内核进程后，在设置中恢复。' };
      }
      if (control.reason && run.status === 'completed') run.status = control.reason === 'timedout' ? 'failed' : control.reason;
      run.finishedAt = this.clock(); delete run.lastSavedAt;
      const artifact = join(this.dataDir, 'results', run.id + '.md');
      try {
        atomicWrite(artifact, '# ' + task.title + '\n\n' + (run.output || run.messages.at(-1)?.text || '') + (run.error ? '\n\n运行说明：' + run.error : '') + '\n');
        run.artifact = artifact;
      } catch { this.lastError = '任务结果已记录，Markdown 导出失败'; }
      this.persist();
    }
  }
  syncManaged(run) {
    const job = managedJob(this.orchestratorRoot, run.managedJobId);
    if (!job) return null;
    const task = this.task(run.taskId);
    let sameProject = false;
    try { sameProject = realpathSync.native(job.project).toLowerCase() === realpathSync.native(task.cwd).toLowerCase(); } catch { /* A moved or deleted project requires attention. */ }
    if (!sameProject) throw new Error('桥接任务与 Jws 项目不匹配，请人工核对');
    if (job.sessionId !== 'session-' + run.managedJobId) throw new Error('桥接任务与 Jws 会话不匹配，请人工核对');
    const changed = run.managed?.state !== job.state || run.managed?.lastRound !== job.lastRound || run.managed?.review?.path !== job.review?.path;
    let workerDocument = run.managed?.workerDocument ?? null;
    if (run.handoffDir && job.state === 'awaiting_review') {
      const round = /^[0-9a-f-]{36}$/i.test(job.lastRound ?? '') ? job.lastRound : 'latest';
      workerDocument = join(run.handoffDir, 'deepseek-' + round + '.md');
      if (!existsSync(workerDocument)) atomicWrite(workerDocument, '# DeepSeek 工作台交回\n\n' + (job.lastResponse || '本轮没有可读取的文字结果。') + '\n');
    }
    let reviewDocument = run.managed?.reviewDocument ?? null;
    if (run.handoffDir && job.review?.path) {
      try {
        const reviewsRoot = realpathSync.native(join(this.orchestratorRoot, '.luyou', 'reviews'));
        const reportPath = realpathSync.native(job.review.path);
        if (!projectInside(reviewsRoot, reportPath)) throw new Error('验收报告路径不在交接目录');
        const report = JSON.parse(readFileSync(reportPath, 'utf8'));
        const key = basename(reportPath, '.json');
        if (!/^[0-9a-f-]{1,80}$/i.test(key)) throw new Error('验收报告名称无效');
        reviewDocument = join(run.handoffDir, 'review-' + key + '.md');
        if (!existsSync(reviewDocument)) atomicWrite(reviewDocument, '# 验收报告\n\n' + '验收人：' + String(report.reviewer ?? '') + '\n\n结论：' + String(report.verdict ?? '') + '\n\n' + String(report.summary ?? '') + '\n\n## 问题\n\n' + JSON.stringify(report.findings ?? [], null, 2) + '\n\n## 检查\n\n' + JSON.stringify(report.checks ?? [], null, 2) + '\n');
      } catch { /* The CLI's own report remains authoritative when copying is unavailable. */ }
    }
    run.managed = { state: job.state, sessionId: job.sessionId, lastRound: job.lastRound ?? null, lastResponse: job.lastResponse ?? '', workerDocument, reviewDocument, review: job.review ?? null, error: job.error ?? null, commit: job.push?.commit ?? job.commit?.commit ?? null };
    if (changed) {
      const labels = { queued: '总控已派发，等待工作台领取', running: 'DeepSeek 正在工作台执行', awaiting_review: 'DeepSeek 已交回，等待 Codex 验收', reviewing: 'Codex 正在独立验收', changes_requested: '验收发现问题，等待返工', blocked: '验收遇到阻塞', approved: '验收通过，尚未推送', committed: '已提交，等待推送', pushed: '已推送验收后的提交', push_failed: '提交后推送失败', failed: 'DeepSeek 工作台任务失败', interrupted: 'DeepSeek 工作台任务中断' };
      run.events.push({ at: this.clock(), kind: 'managed', text: labels[job.state] ?? ('桥接任务状态：' + job.state) });
      run.events = run.events.slice(-100); this.persist();
    }
    return job;
  }
  async executeManaged(task, run, control) {
    run.status = 'running'; run.startedAt = this.clock(); this.persist();
    control.abort = new AbortController();
    const timeout = setTimeout(() => { control.reason = 'timedout'; control.abort.abort(); }, this.settings.timeoutMinutes * 60000);
    let monitor;
    try {
      this.validateManaged(task.cwd, task.schedule, task.manager ?? 'codex');
      mkdirSync(join(this.orchestratorRoot, '.luyou', 'instructions'), { recursive: true });
      run.handoffDir = join(this.dataDir, 'handoffs', run.managedJobId);
      mkdirSync(run.handoffDir, { recursive: true });
      const requirement = join(run.handoffDir, 'requirement.md');
      if (!existsSync(requirement)) atomicWrite(requirement, '# 用户交办\n\n' + task.prompt + (task.inputDocument ? '\n\n# 需求文档：' + task.inputDocument.name + '\n\n' + task.inputDocument.content : '') + '\n');
      run.inputDocument = run.followup ? join(run.handoffDir, 'followup-' + run.id + '.md') : requirement;
      if (run.followup) atomicWrite(run.inputDocument, '# 用户补充指令\n\n' + run.prompt + '\n\n原始需求见 requirement.md。\n');
      // Bind the UI's push choice before Codex submits or resumes the job.
      atomicWrite(join(this.orchestratorRoot, '.luyou', 'policies', run.managedJobId + '.json'), { version: 1, id: run.managedJobId, project: task.cwd, allowPush: task.push === true });
      const manager = task.manager === 'antigravity' ? 'Antigravity' : 'Codex';
      monitor = setInterval(() => { try { this.syncManaged(run); } catch (error) { this.lastError = safeError(error); } }, 1000);
      if (task.execution === 'staged') {
        await this.runStaged(task, run, control);
      } else {
        run.events.push({ at: this.clock(), kind: 'manager', text: manager + ' 开始阅读需求文档并派发给 DeepSeek 工作台' }); this.persist();
        const result = await runManager(task, run, this.orchestratorRoot, { signal: control.abort.signal, timeoutMs: this.settings.timeoutMinutes * 60000, runner: this.managerRunner });
        run.output = String(result.stdout ?? '').slice(-64000);
        const job = this.syncManaged(run);
        if (result.exitCode !== 0) throw new Error(manager + ' 退出异常：' + (result.stderr || ('退出码 ' + result.exitCode)).slice(-1200));
        if (!run.output.trim()) throw new Error(manager + ' 未返回最终结果，请查看任务状态');
        if (!job) { run.status = 'needs_attention'; run.error = '未找到本轮关联的 DeepSeek 工作台任务，不能确认已经派发或验收'; }
        else if ((job.state === 'pushed' && task.push) || (job.state === 'approved' && !task.push)) run.status = 'completed';
        else if (job.state === 'pushed') { run.status = 'needs_attention'; run.error = '工作台记录显示已推送，但本次交办没有授权推送，请核对远端'; }
        else if (job.state === 'failed') { run.status = 'failed'; run.error = safeError(job.error || 'DeepSeek 工作台执行失败'); }
        else { run.status = 'needs_attention'; run.error = job.state === 'approved' && task.push ? '验收已通过，但尚未完成推送' : '总控已停止；工作台任务当前状态：' + job.state + (job.error ? ' · ' + safeError(job.error) : ''); }
      }
    } catch (error) {
      run.status = control.reason === 'cancelled' ? 'cancelled' : control.reason === 'interrupted' ? 'interrupted' : 'failed';
      run.error = control.reason === 'timedout' ? '总控超过时限，已停止总控进程；DeepSeek 工作台中的任务可能仍在运行' : control.reason ? '已停止总控进程；DeepSeek 工作台中的任务可能仍在运行' : safeError(error);
    } finally {
      clearTimeout(timeout); clearInterval(monitor);
      let job;
      try { job = this.syncManaged(run); } catch (error) { run.status = 'needs_attention'; run.error = safeError(error); }
      if (job && ['queued', 'running'].includes(job.state)) {
        run.status = 'needs_attention';
        run.error = '总控已停止，但 DeepSeek 工作台任务仍在排队或运行；请先在工作台核对或停止该会话。';
        this.state.runtimeBlocked = { at: this.clock(), runId: run.id, message: 'DeepSeek 工作台中仍有未确认结束的总控任务。请先核对会话，再在设置中恢复调度。' };
      }
      run.finishedAt = this.clock();
      const artifact = join(this.dataDir, 'results', run.id + '.md');
      try { atomicWrite(artifact, '# ' + task.title + '\n\n' + (run.output || '') + (run.error ? '\n\n运行说明：' + run.error : '') + '\n'); run.artifact = artifact; }
      catch { this.lastError = '任务结果已记录，Markdown 导出失败'; }
      this.persist();
    }
  }

  /** 三段式：派工进程、等 DeepSeek 交回、逐个验收进程，最后闸门与推送。 */
  async runStaged(task, run, control) {
    const chain = task.chain ?? plan(task.level ?? 'complex');
    const reviewers = chain.reviewers ?? [];
    const dispatchActor = chain.dispatchActor === 'antigravity' ? 'antigravity' : 'codex';
    const stamp = message => { run.events.push({ at: this.clock(), kind: 'stage', text: message }); run.events = run.events.slice(-100); this.persist(); };
    const collect = result => { run.output = (run.output + '\n\n' + String(result?.stdout ?? '')).trim().slice(-64000); };

    const dispatchName = dispatchActor === 'antigravity' ? 'Antigravity' : 'Codex';
    stamp(dispatchName + ' 开始拆解需求并派工（只派工，不验收）');
    const dispatched = await runManager(task, run, this.orchestratorRoot, { actor: dispatchActor, role: 'dispatch', reviewers, signal: control.abort.signal, timeoutMs: this.settings.timeoutMinutes * 60000, runner: this.managerRunner });
    collect(dispatched);
    if (dispatched.exitCode !== 0) throw new Error(dispatchName + ' 派工退出异常：' + String(dispatched.stderr ?? ('退出码 ' + dispatched.exitCode)).slice(-1200));

    stamp('等待 DeepSeek 工作台交回结果');
    const waiting = await this.waitForManaged(run, control, ['awaiting_review', 'changes_requested', 'blocked', 'approved', 'failed', 'interrupted']);
    if (['changes_requested', 'blocked', 'failed', 'interrupted'].includes(waiting.state)) {
      run.status = 'needs_attention';
      run.error = 'DeepSeek 工作台任务未交回可验收的结果：' + waiting.state + (waiting.error ? ' · ' + safeError(waiting.error) : '');
      return;
    }
    if (waiting.state !== 'awaiting_review') { run.status = 'needs_attention'; run.error = '工作台任务状态异常：' + waiting.state; return; }

    for (const reviewer of reviewers) {
      const label = reviewer === 'antigravity' ? 'Antigravity' : 'Codex';
      stamp(label + ' 开始独立验收');
      const reviewed = await runManager(task, run, this.orchestratorRoot, { actor: reviewer, role: 'review', reviewer, signal: control.abort.signal, timeoutMs: this.settings.timeoutMinutes * 60000, runner: this.managerRunner });
      collect(reviewed);
      if (reviewed.exitCode !== 0) throw new Error(label + ' 验收退出异常：' + String(reviewed.stderr ?? ('退出码 ' + reviewed.exitCode)).slice(-1200));
      const job = this.syncManaged(run);
      const recorded = (job?.reviews ?? []).some(row => row.reviewer === reviewer) || job?.review?.reviewer === reviewer;
      if (!recorded) { run.status = 'needs_attention'; run.error = label + ' 没有提交验收报告，闸门不能放行'; return; }
      if (job.state === 'changes_requested' || job.state === 'blocked') { run.status = 'needs_attention'; run.error = label + ' 验收未通过，需要返工或人工核对'; return; }
    }

    const sealed = this.syncManaged(run);
    const reviews = sealed?.reviews ?? (sealed?.review ? [sealed.review] : []);
    const verdict = gate(task.level ?? 'complex', reviews);
    if (!verdict.pass) {
      run.status = 'needs_attention';
      run.error = '验收闸门未通过：' + (verdict.failed?.length ? verdict.failed.join('、') + ' 要求返工' : '还有验收人未提交报告');
      return;
    }
    stamp('验收闸门通过' + (task.push ? '，准备推送' : ''));
    if (task.push) {
      const pushed = await this.finishManaged(task, run);
      if (!pushed.ok) { run.status = 'needs_attention'; run.error = '推送失败：' + pushed.error; return; }
      stamp('已提交并推送');
    }
    run.status = 'completed';
    stamp('链路完成');
  }

  async waitForManaged(run, control, states) {
    const deadline = Date.now() + this.settings.timeoutMinutes * 60000;
    let job = null;
    while (Date.now() < deadline) {
      if (control.abort?.signal.aborted) throw new Error('已停止');
      job = this.syncManaged(run);
      if (job && states.includes(job.state)) return job;
      await new Promise(done => setTimeout(done, 1500));
    }
    if (!job) throw new Error('没有找到桥接任务');
    return job;
  }

  finishManaged(task, run) {
    return new Promise(resolveValue => {
      const message = String(task.title || 'Jws 交办').replace(/[\r\n]+/g, ' ').slice(0, 120);
      const environment = { ...process.env, LUYOU_STATE_DIR: join(this.orchestratorRoot, '.luyou'), LUYOU_ALLOWED_ROOT: resolve(this.orchestratorRoot, '..') };
      delete environment.ELECTRON_RUN_AS_NODE;
      const child = spawn(process.execPath, [join(this.orchestratorRoot, 'src', 'cli.mjs'), 'finish', '--id', run.managedJobId, '--message', message], { cwd: this.orchestratorRoot, env: environment, windowsHide: true });
      let stderr = '', stdout = '';
      const timer = setTimeout(() => { try { child.kill(); } catch { /* Already gone. */ } resolveValue({ ok: false, error: '推送超时' }); }, 120000);
      child.stderr.on('data', chunk => { stderr += chunk; });
      child.stdout.on('data', chunk => { stdout += chunk; });
      child.on('error', error => { clearTimeout(timer); resolveValue({ ok: false, error: safeError(error) }); });
      child.on('close', code => { clearTimeout(timer); try { this.syncManaged(run); } catch { /* Status is recorded by the caller. */ } resolveValue(code === 0 ? { ok: true, stdout } : { ok: false, error: String(stderr || stdout || ('退出码 ' + code)).slice(-800) }); });
    });
  }

  async library(force = false) {
    if (!force && this.libraryCache && this.clock() - this.libraryReadAt < 30000) return this.libraryCache;
    const legacy = await legacyLibrary(this.legacyHome, join(this.dataDir, 'read-cache'));
    this.libraryCache = { projects: mergeProjects(localProjects(this.settings.projectsRoot, this.root), legacy.projects), notes: [...this.state.notes, ...legacy.notes].sort((a, b) => b.updatedAt - a.updatedAt), legacyAvailable: legacy.available, error: legacy.error };
    this.libraryReadAt = this.clock(); return this.libraryCache;
  }
  saveNote(value) {
    const row = object(value), title = text(row.title, '资料标题', 120), content = text(row.content, '资料内容', 100000);
    let note = row.id ? this.state.notes.find(note => note.id === row.id) : null;
    if (row.id && !note) throw new WorkbenchError(404, '这份本地资料不存在');
    if (!note) { note = { id: id(), createdAt: this.clock(), source: '工作台', readonly: false }; this.state.notes.push(note); }
    Object.assign(note, { title, content, updatedAt: this.clock(), path: join(this.dataDir, 'notes', note.id + '.md') });
    atomicWrite(note.path, '# ' + title + '\n\n' + content + '\n');
    this.persist(); this.libraryCache = null; return note;
  }
  async checkKernel() {
    if (this.running.size || this.checking) throw new WorkbenchError(409, 'DSH 正在执行任务或连接检查，请稍后再试');
    if (this.state.runtimeBlocked) throw new WorkbenchError(409, '请先核对并关闭遗留的 DSH 内核，再恢复调度');
    this.checking = true;
    const task = { cwd: this.root, allowedHarnesses: [] };
    let kernel;
    try { kernel = await this.kernelFactory(this.settings, this.paths, task); await kernel.start(); return { ok: true, message: 'DSH SDK 握手通过，未发起模型任务', at: this.clock() }; }
    catch (error) { throw new WorkbenchError(502, safeError(error)); }
    finally {
      try { await kernel?.close(); }
      catch (error) { this.state.runtimeBlocked = { at: this.clock(), message: '连接检查的 DSH 内核未确认退出，请关闭遗留进程后恢复调度。' }; this.persist(); throw new WorkbenchError(502, safeError(error)); }
      finally { this.checking = false; }
    }
  }
  recoverScheduler() {
    if (this.running.size || this.checking) throw new WorkbenchError(409, '请等待当前内核停止');
    const run = this.state.runs.find(value => value.id === this.state.runtimeBlocked?.runId);
    if (run?.managedJobId && ['queued', 'running'].includes(managedJob(this.orchestratorRoot, run.managedJobId)?.state)) throw new WorkbenchError(409, 'DeepSeek 工作台任务仍在排队或运行，请先处理该会话');
    delete this.state.runtimeBlocked; this.persist(); void this.tick(); return { ok: true };
  }
}
