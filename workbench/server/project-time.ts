import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { atomicWrite } from '../../hub/src/atomic.ts';
import { ProjectManagerError } from './project-manager.ts';
import { formatProjectTimeInput, parseProjectTimeInput } from '../shared/project-time-date.ts';
import type { StudioProject } from './types.ts';
import type { ProjectTimeEntry, ProjectTimeOverview, ProjectTimeSegment, ProjectTimeTimer, ProjectWorkItemView } from '../shared/project-manager.ts';

interface Event { timerId: string; projectId: string; type: string; note: string; at: number; timer: ProjectTimeTimer; }
interface State { version: 1; entries: ProjectTimeEntry[]; timer: ProjectTimeTimer | null; events: Event[]; }
interface Dependencies { projects: () => StudioProject[]; workItems: (id: string) => ProjectWorkItemView[]; projectStatus?: (id: string) => string; clock?: () => number; autoCheckpoint?: boolean; }
const HOUR = 3600000; const GAP = 120000;
const fail = (message: string, status = 400): never => { throw new ProjectManagerError(status, message); };
const object = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const stamp = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= 8640000000000000;
const text = (value: unknown, label: string, max = 2000) => { if (typeof value !== 'string' || !value.trim() || value.includes('\0') || value.length > max) return fail(`${label}需为 1–${max} 个字符`); return value.trim(); };
const millis = (segments: ProjectTimeSegment[]) => segments.reduce((total, part) => total + part.endAt - part.startAt, 0);
function segments(value: unknown): ProjectTimeSegment[] {
  if (!Array.isArray(value) || value.length > 200) return fail('时间区间格式无效或超过 200 段');
  let end = -1;
  for (const part of value) {
    if (!object(part) || !stamp(part.startAt) || !stamp(part.endAt) || part.endAt <= part.startAt || part.startAt < end || part.endAt - part.startAt > 24 * HOUR) return fail('时间区间无效、重叠或超过单段 24 小时');
    end = part.endAt;
  }
  if (millis(value) > 24 * HOUR) return fail('单条记录超过 24 小时，请拆分补记');
  return structuredClone(value);
}
const intersects = (a: ProjectTimeSegment[], b: ProjectTimeSegment[]) => a.some(left => b.some(right => left.startAt < right.endAt && right.startAt < left.endAt));

export class ProjectTimeService {
  private readonly file: string; private readonly deps: Dependencies; private initialized = false; private interval: NodeJS.Timeout | null = null;
  lastError = '';
  constructor(dataDir: string, deps: Dependencies) {
    this.file = join(dataDir, 'project-time.json'); this.deps = deps;
    if (deps.autoCheckpoint !== false) { this.interval = setInterval(() => { try { this.checkpoint(); this.lastError = ''; } catch { this.lastError = '计时检查点保存失败，请停止并核对记录'; } }, 15000); this.interval.unref(); }
  }
  dispose() { if (this.interval) clearInterval(this.interval); this.interval = null; }
  private now() { const now = (this.deps.clock ?? Date.now)(); if (!stamp(now)) return fail('当前时钟无效', 500); return now; }
  private save(state: State) { try { mkdirSync(dirname(this.file), { recursive: true }); atomicWrite(this.file, JSON.stringify(state, null, 2) + '\n'); } catch { return fail('工时记录保存失败，原文件已保留', 500); } }
  private validateTimer(timer: unknown): asserts timer is ProjectTimeTimer {
    if (!object(timer) || typeof timer.id !== 'string' || typeof timer.projectId !== 'string' || !(timer.workItemId === null || typeof timer.workItemId === 'string') || !Number.isSafeInteger(timer.revision) || (timer.revision as number) < 1 ||
      typeof timer.state !== 'string' || !['running', 'paused', 'recovery'].includes(timer.state) || !stamp(timer.checkpointAt) || !stamp(timer.createdAt) || !stamp(timer.updatedAt) || typeof timer.note !== 'string') throw new Error();
    text(timer.note, '计时说明');
    const closed = segments(timer.segments);
    if (millis(closed) > 12 * HOUR) throw new Error();
    if (timer.state === 'running') { if (!stamp(timer.activeSince) || timer.checkpointAt < timer.activeSince || closed.some(part => part.endAt > (timer.activeSince as number)) || millis(closed) + timer.checkpointAt - timer.activeSince > 12 * HOUR) throw new Error(); }
    else if (timer.activeSince !== null) throw new Error();
  }
  private load(): State {
    let state: State;
    if (!existsSync(this.file)) state = { version: 1, entries: [], timer: null, events: [] };
    else try {
      const raw: unknown = JSON.parse(readFileSync(this.file, 'utf8'));
      if (!object(raw) || raw.version !== 1 || !Array.isArray(raw.entries) || !Array.isArray(raw.events) || raw.timer === undefined) throw new Error();
      state = raw as unknown as State; const seen = new Set<string>();
      for (const entry of state.entries) {
        if (!object(entry) || typeof entry.id !== 'string' || seen.has(entry.id) || typeof entry.projectId !== 'string' || !(entry.workItemId === null || typeof entry.workItemId === 'string') || !['manual', 'timer'].includes(entry.source) ||
          !['draft', 'confirmed', 'void'].includes(entry.status) || !Number.isSafeInteger(entry.revision) || entry.revision < 1 || !stamp(entry.createdAt) || !stamp(entry.updatedAt) || !Array.isArray(entry.history)) throw new Error();
        text(entry.note, '工时说明'); const parts = segments(entry.segments); if (!parts.length) throw new Error();
        if (entry.source === 'timer' && typeof entry.timerId !== 'string' || entry.source === 'manual' && (entry.timerId !== undefined || parts.length !== 1)) throw new Error();
        for (const event of entry.history) { if (!object(event) || typeof event.type !== 'string' || typeof event.note !== 'string' || typeof event.entryNote !== 'string' || !(event.workItemId === null || typeof event.workItemId === 'string') || !['draft', 'confirmed', 'void'].includes(event.status) || !stamp(event.at)) throw new Error(); segments(event.segments); }
        const latest = entry.history.at(-1);
        if (entry.history.length !== entry.revision || !latest || JSON.stringify(latest.segments) !== JSON.stringify(entry.segments) || latest.entryNote !== entry.note || latest.workItemId !== entry.workItemId || latest.status !== entry.status) throw new Error();
        seen.add(entry.id);
      }
      const confirmed = state.entries.filter(entry => entry.status === 'confirmed');
      if (confirmed.some((entry, index) => confirmed.slice(index + 1).some(other => intersects(entry.segments, other.segments)))) throw new Error();
      if (state.timer !== null) this.validateTimer(state.timer);
      for (const event of state.events) { if (!object(event) || typeof event.timerId !== 'string' || typeof event.projectId !== 'string' || typeof event.type !== 'string' || typeof event.note !== 'string' || !stamp(event.at)) throw new Error(); this.validateTimer(event.timer); if (event.timerId !== event.timer.id || event.projectId !== event.timer.projectId) throw new Error(); }
    } catch { return fail('工时数据无效，原文件已保留', 500); }
    const first = !this.initialized; this.initialized = true;
    const timer = state.timer; const now = this.now();
    if (timer?.state === 'running' && (first || now < timer.checkpointAt || now - timer.checkpointAt > GAP || millis(timer.segments) + now - timer.activeSince! > 12 * HOUR)) {
      const cut = timer.checkpointAt;
      this.close(timer, cut); timer.state = 'recovery'; timer.revision++; timer.updatedAt = now;
      this.event(state, timer, 'recovered', '服务重启、时钟变化或检查点间隔过长；仅保留至已保存检查点，之后需人工核对');
      try { this.save(state); } catch (error) { this.initialized = false; throw error; }
    }
    return state;
  }
  private change<T>(update: (state: State) => T): T { const state = this.load(); const result = update(state); this.save(state); return structuredClone(result); }
  private project(id: string) { return this.deps.projects().find(project => project.id === id) ?? fail('项目不存在', 404); }
  private target(projectId: string, value: unknown, allowCancelled = false): string | null {
    this.project(projectId); if (value === null || value === undefined) return null;
    if (typeof value !== 'string') return fail('工作项编号无效');
    const item = this.deps.workItems(projectId).find(item => item.id === value && item.projectId === projectId);
    if (!item || !allowCancelled && item.status === 'cancelled') return fail('工作项不属于当前项目、已移除或已取消', 409); return item.id;
  }
  private canRun(projectId: string, workItemId: string | null) { this.target(projectId, workItemId); const status = this.deps.projectStatus?.(projectId); if (status && !['active', 'planned'].includes(status)) fail('请先将项目恢复为进行中，再开始或继续计时', 409); }
  private revision(record: { revision: number }, input: unknown) { if (!Number.isSafeInteger(input)) fail('请提供当前修订号'); if (record.revision !== input) fail('工时记录已变化，请刷新后重试', 409); }
  private key(prefix: string, projectId: string, clientId: unknown) { return clientId === undefined ? randomUUID() : createHash('sha256').update(prefix + ':' + projectId + ':' + text(clientId, '创建标识', 200)).digest('hex').slice(0, 24); }
  private range(startAt: unknown, endAt: unknown) { const result = segments([{ startAt, endAt }]); if (result[0]!.endAt > this.now()) fail('工时结束时间不能晚于当前时间'); return result; }
  private entry(state: State, id: string) { const entry = state.entries.find(entry => entry.id === id) ?? fail('工时明细不存在', 404); this.project(entry.projectId); return entry; }
  private audit(entry: ProjectTimeEntry, type: string, note: string) { entry.revision++; entry.updatedAt = this.now(); entry.history.push({ type, note, entryNote: entry.note, workItemId: entry.workItemId, status: entry.status, at: this.now(), segments: structuredClone(entry.segments) }); }
  private event(state: State, timer: ProjectTimeTimer, type: string, note: string) { state.events.push({ timerId: timer.id, projectId: timer.projectId, type, note, at: this.now(), timer: structuredClone(timer) }); }
  private close(timer: ProjectTimeTimer, endAt: number) { if (timer.activeSince !== null) { if (endAt > timer.activeSince) timer.segments.push({ startAt: timer.activeSince, endAt }); timer.checkpointAt = Math.max(timer.checkpointAt, endAt); } timer.activeSince = null; }
  private reserved(timer: ProjectTimeTimer | null) { return timer ? [...timer.segments, ...(timer.activeSince !== null && this.now() > timer.activeSince ? [{ startAt: timer.activeSince, endAt: this.now() }] : [])] : []; }
  overview(projectId: string): ProjectTimeOverview {
    this.project(projectId); const state = this.load(); const entries = state.entries.filter(entry => entry.projectId === projectId); const workItems = this.deps.workItems(projectId);
    const confirmed = entries.filter(entry => entry.status === 'confirmed'); const days = new Map<string, number>(); const work = new Map<string | null, number>();
    for (const entry of confirmed) { work.set(entry.workItemId, (work.get(entry.workItemId) ?? 0) + millis(entry.segments)); for (const part of entry.segments) {
      let cursor = part.startAt;
      while (cursor < part.endAt) { const date = formatProjectTimeInput(cursor).slice(0, 10); const nextDate = new Date(Date.parse(date + 'T00:00:00Z') + 24 * HOUR).toISOString().slice(0, 10); const boundary = parseProjectTimeInput(nextDate + 'T00:00') ?? fail('无法定位上海日期边界', 500); const end = Math.min(part.endAt, boundary); if (end <= cursor) fail('上海日期边界无效', 500); days.set(date, (days.get(date) ?? 0) + end - cursor); cursor = end; }
    } }
    return structuredClone({ entries, timer: state.timer, workItems, now: this.now(), ...(this.lastError ? { error: this.lastError } : {}), summary: { confirmedSeconds: Math.floor(confirmed.reduce((sum, entry) => sum + millis(entry.segments), 0) / 1000), draftSeconds: Math.floor(entries.filter(entry => entry.status === 'draft').reduce((sum, entry) => sum + millis(entry.segments), 0) / 1000),
      legacyMinutes: workItems.reduce((sum, item) => sum + item.actualMinutes, 0), byDay: [...days].sort(([a], [b]) => b.localeCompare(a)).map(([date, ms]) => ({ date, seconds: Math.floor(ms / 1000) })), byWorkItem: [...work].map(([workItemId, ms]) => ({ workItemId, seconds: Math.floor(ms / 1000) })) } });
  }
  hasHistory(projectId: string) { const state = this.load(); return state.timer?.projectId === projectId || state.entries.some(entry => entry.projectId === projectId) || state.events.some(event => event.projectId === projectId); }
  createEntry(projectId: string, input: Record<string, unknown>) {
    this.project(projectId); const id = this.key('entry', projectId, input.clientId); const existing = this.load().entries.find(entry => entry.id === id); if (existing) return structuredClone(existing);
    const entry: ProjectTimeEntry = { id, projectId, workItemId: this.target(projectId, input.workItemId), source: 'manual', status: 'draft', revision: 1, note: text(input.note, '工时说明'), segments: this.range(input.startAt, input.endAt), history: [], createdAt: this.now(), updatedAt: this.now() };
    entry.history.push({ type: 'created', note: entry.note, entryNote: entry.note, workItemId: entry.workItemId, status: entry.status, at: this.now(), segments: structuredClone(entry.segments) }); this.change(state => { state.entries.push(entry); }); return structuredClone(entry);
  }
  patchEntry(id: string, input: Record<string, unknown>) {
    return this.change(state => { const entry = this.entry(state, id); this.revision(entry, input.revision); if (entry.status === 'void') fail('请先恢复已作废记录', 409);
      const reason = text(input.reason, '修改原因'); if (input.startAt !== undefined || input.endAt !== undefined) { if (entry.source !== 'manual') fail('计时分段不能直接改写，请作废后按实际时间补记'); entry.segments = this.range(input.startAt === undefined ? entry.segments[0]!.startAt : input.startAt, input.endAt === undefined ? entry.segments[0]!.endAt : input.endAt); }
      if (input.workItemId !== undefined) entry.workItemId = this.target(entry.projectId, input.workItemId, input.workItemId === entry.workItemId);
      if (input.note !== undefined) entry.note = text(input.note, '工时说明'); entry.status = 'draft'; this.audit(entry, 'corrected', reason); return entry;
    });
  }
  actEntry(id: string, input: Record<string, unknown>) {
    return this.change(state => { const entry = this.entry(state, id); this.revision(entry, input.revision); const note = text(input.note, '核对或操作说明');
      if (input.action === 'confirm') {
        if (entry.status !== 'draft') fail('仅待核对记录可以确认', 409);
        if (entry.segments.some(part => part.endAt > this.now())) fail('记录包含晚于当前时钟的时间，请核对时钟或更正记录', 409);
        if (state.entries.some(other => other.id !== id && other.status === 'confirmed' && intersects(entry.segments, other.segments)) || intersects(entry.segments, this.reserved(state.timer))) fail('记录与已确认工时或当前计时重叠，请先核对区间', 409);
        entry.status = 'confirmed';
      } else if (input.action === 'void') { if (entry.status === 'void') fail('记录已作废', 409); entry.status = 'void'; }
      else if (input.action === 'reopen') { if (entry.status !== 'void') fail('仅已作废记录可以恢复', 409); entry.status = 'draft'; }
      else fail('不支持的工时操作');
      this.audit(entry, String(input.action), note); return entry;
    });
  }
  startTimer(projectId: string, input: Record<string, unknown>) {
    this.project(projectId); const id = this.key('timer', projectId, input.clientId);
    return this.change(state => {
      if (state.timer?.id === id) return state.timer;
      if (state.events.some(event => event.timerId === id)) fail('本次计时已结束或放弃，请刷新后开始新的计时', 409);
      if (state.timer) fail('已有计时正在进行或等待处理，请先结束或放弃原计时', 409);
      const workItemId = this.target(projectId, input.workItemId); this.canRun(projectId, workItemId);
      const timer: ProjectTimeTimer = { id, projectId, workItemId, revision: 1, state: 'running', segments: [], activeSince: this.now(), checkpointAt: this.now(), note: text(input.note, '计时说明'), createdAt: this.now(), updatedAt: this.now() };
      state.timer = timer; this.event(state, timer, 'started', timer.note); return timer;
    });
  }
  checkpoint() { const state = this.load(); if (state.timer?.state === 'running') { state.timer.checkpointAt = this.now(); this.save(state); } }
  actTimer(id: string, input: Record<string, unknown>): ProjectTimeTimer | ProjectTimeEntry | { ok: true } {
    return this.change(state => {
      if (input.action === 'finish') { const existing = state.entries.find(entry => entry.timerId === id); if (existing) return existing; }
      if (input.action === 'discard' && state.events.some(event => event.timerId === id && event.type === 'discarded')) return { ok: true as const };
      const timer = state.timer ?? fail('当前计时不存在或已变化', 409); if (timer.id !== id) fail('当前计时不存在或已变化', 409); this.project(timer.projectId); this.revision(timer, input.revision); const note = text(input.note, '计时操作说明');
      if (input.action === 'pause') { if (timer.state !== 'running') fail('当前计时不在运行', 409); this.close(timer, this.now()); timer.state = 'paused'; }
      else if (input.action === 'resume') {
        if (timer.state === 'running') fail('计时已经在运行', 409); this.canRun(timer.projectId, timer.workItemId);
        if (millis(timer.segments) >= 12 * HOUR || timer.segments.length >= 199 || timer.segments.some(part => part.endAt > this.now())) fail('计时区间超限或与当前时钟不符，请先结束并核对', 409);
        timer.activeSince = this.now(); timer.checkpointAt = this.now(); timer.state = 'running';
      } else if (input.action === 'finish') {
        this.close(timer, this.now()); if (!timer.segments.length) fail('尚无可保存的计时时间，可放弃本次计时', 409);
        const entry: ProjectTimeEntry = { id: randomUUID(), projectId: timer.projectId, workItemId: timer.workItemId, timerId: timer.id, source: 'timer', status: 'draft', revision: 1, note: timer.note, segments: segments(timer.segments), history: [{ type: 'finished', note, entryNote: timer.note, workItemId: timer.workItemId, status: 'draft', at: this.now(), segments: structuredClone(timer.segments) }], createdAt: this.now(), updatedAt: this.now() };
        timer.state = 'paused'; timer.updatedAt = this.now(); this.event(state, timer, 'finished', note); state.entries.push(entry); state.timer = null; return entry;
      } else if (input.action === 'discard') { this.close(timer, this.now()); timer.state = 'paused'; this.event(state, timer, 'discarded', note); state.timer = null; return { ok: true as const }; }
      else fail('不支持的计时操作');
      timer.revision++; timer.updatedAt = this.now(); this.event(state, timer, String(input.action), note); return timer;
    });
  }
}
