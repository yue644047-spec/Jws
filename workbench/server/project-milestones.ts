import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { atomicWrite } from '../../hub/src/atomic.ts';
import { ProjectManagerError } from './project-manager.ts';
import type { StudioProject } from './types.ts';
import type { ProjectMilestone, ProjectMilestonePlan, ProjectMilestoneReview, ProjectMilestoneView, ProjectMilestonesOverview, ProjectWorkItemView } from '../shared/project-manager.ts';

interface State { version: 1; items: ProjectMilestone[]; }
interface Dependencies { projects: () => StudioProject[]; workItems: (id: string) => ProjectWorkItemView[]; clock?: () => number; }
const object = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const fail = (message: string, status = 400): never => { throw new ProjectManagerError(status, message); };
const text = (value: unknown, label: string, max: number) => {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0') || value.length > max) return fail(`${label}需为 1–${max} 个字符`);
  return value.trim();
};
const ids = (value: unknown, label: string, max: number): string[] => {
  if (!Array.isArray(value) || value.length > max || value.some(id => typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/u.test(id)) || new Set(value).size !== value.length) return fail(`${label}需为最多 ${max} 个不重复的有效编号`);
  return [...value];
};
function date(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(value) || !Number.isFinite(Date.parse(value + 'T00:00:00Z')) || new Date(value + 'T00:00:00Z').toISOString().slice(0, 10) !== value) return fail('里程碑日期无效');
  return value;
}
function plan(input: Record<string, unknown>): ProjectMilestonePlan {
  if (!Array.isArray(input.criteria) || !input.criteria.length || input.criteria.length > 12) return fail('阶段验收标准需为 1–12 条');
  const result: ProjectMilestonePlan = { name: text(input.name, '里程碑名称', 160), goal: text(input.goal, '阶段目标', 8000),
    criteria: input.criteria.map(value => text(value, '阶段验收标准', 1000)), workItemIds: ids(input.workItemIds === undefined ? [] : input.workItemIds, '成员工作项', 200),
    dependsOn: ids(input.dependsOn === undefined ? [] : input.dependsOn, '上游里程碑', 20), startDate: date(input.startDate ?? null), targetDate: date(input.targetDate ?? null) };
  if (result.startDate && result.targetDate && result.startDate > result.targetDate) return fail('开始日期不能晚于目标日期');
  return result;
}
const snapshot = (item: ProjectMilestonePlan): ProjectMilestonePlan => ({ name: item.name, goal: item.goal, criteria: [...item.criteria], workItemIds: [...item.workItemIds], dependsOn: [...item.dependsOn], startDate: item.startDate, targetDate: item.targetDate });
function storedPlan(value: unknown): ProjectMilestonePlan {
  if (!object(value) || !Array.isArray(value.workItemIds) || !Array.isArray(value.dependsOn) || !Array.isArray(value.criteria) ||
    !(value.startDate === null || typeof value.startDate === 'string') || !(value.targetDate === null || typeof value.targetDate === 'string')) throw new Error('Invalid stored plan');
  const parsed = plan(value);
  if (JSON.stringify(snapshot(value as unknown as ProjectMilestonePlan)) !== JSON.stringify(parsed)) throw new Error('Noncanonical stored plan');
  return parsed;
}
const scope = (item: ProjectMilestonePlan) => JSON.stringify({ name: item.name, goal: item.goal, criteria: item.criteria, workItemIds: [...item.workItemIds].sort(), dependsOn: [...item.dependsOn].sort() });
function graph(state: State): void {
  const byId = new Map(state.items.map(item => [item.id, item])); const done = new Set<string>(); const visiting = new Set<string>();
  const visit = (item: ProjectMilestone) => {
    if (visiting.has(item.id)) return fail('里程碑依赖存在循环或自依赖');
    if (done.has(item.id)) return;
    visiting.add(item.id);
    for (const id of item.dependsOn) { const parent = byId.get(id); if (!parent || parent.projectId !== item.projectId) return fail('上游里程碑必须属于同一项目且已存在'); visit(parent); }
    visiting.delete(item.id); done.add(item.id);
  };
  for (const item of state.items) visit(item);
}

export class ProjectMilestoneService {
  private readonly file: string; private readonly deps: Dependencies;
  constructor(dataDir: string, deps: Dependencies) { this.file = join(dataDir, 'project-milestones.json'); this.deps = deps; }
  private now() { return (this.deps.clock ?? Date.now)(); }
  private project(id: string) { return this.deps.projects().find(project => project.id === id) ?? fail('项目不存在', 404); }
  private load(): State {
    if (!existsSync(this.file)) return { version: 1, items: [] };
    try {
      const value: unknown = JSON.parse(readFileSync(this.file, 'utf8'));
      if (!object(value) || value.version !== 1 || !Array.isArray(value.items)) throw new Error();
      const state = value as unknown as State; const seen = new Set<string>();
      for (const item of state.items) {
        if (!object(item) || typeof item.id !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/u.test(item.id) || seen.has(item.id) || typeof item.projectId !== 'string' ||
          ![item.revision, item.version].every(value => Number.isSafeInteger(value) && value > 0) || !['planned', 'accepted', 'cancelled'].includes(item.status) ||
          !Array.isArray(item.reviews) || !Array.isArray(item.versions) || !Array.isArray(item.history) || !Number.isFinite(item.createdAt) || !Number.isFinite(item.updatedAt) || !(item.acceptanceId === null || typeof item.acceptanceId === 'string')) throw new Error();
        storedPlan(item);
        if (item.versions.length !== item.version) throw new Error();
        for (const [index, version] of item.versions.entries()) {
          if (!object(version) || version.version !== index + 1 || typeof version.reason !== 'string' || !version.reason.trim() || !Number.isFinite(version.at)) throw new Error();
          storedPlan(version.plan);
        }
        if (scope(item.versions.at(-1)!.plan) !== scope(item)) throw new Error();
        const reviewIds = new Set<string>();
        for (const review of item.reviews) {
          if (!object(review) || typeof review.id !== 'string' || reviewIds.has(review.id) || !Number.isSafeInteger(review.version) || review.version < 1 || typeof review.note !== 'string' || !Number.isFinite(review.at) ||
            !object(review.plan) || !Array.isArray(review.items) || !Array.isArray(review.upstream) || !Array.isArray(review.checkedCriteria)) throw new Error();
          const reviewed = storedPlan(review.plan); text(review.note, '验收说明', 2000);
          if (!reviewed.workItemIds.length || review.items.length !== reviewed.workItemIds.length || review.upstream.length !== reviewed.dependsOn.length ||
            new Set(review.checkedCriteria).size !== reviewed.criteria.length || review.checkedCriteria.some(index => !Number.isSafeInteger(index) || index < 0 || index >= reviewed.criteria.length)) throw new Error();
          const memberIds = new Set<string>(); const parentIds = new Set<string>();
          for (const ref of review.items) { if (!object(ref) || typeof ref.id !== 'string' || memberIds.has(ref.id) || !reviewed.workItemIds.includes(ref.id) || !Number.isSafeInteger(ref.requirementVersion) || ref.requirementVersion < 1 || typeof ref.acceptanceId !== 'string' || !ref.acceptanceId) throw new Error(); memberIds.add(ref.id); }
          for (const ref of review.upstream) { if (!object(ref) || typeof ref.id !== 'string' || parentIds.has(ref.id) || !reviewed.dependsOn.includes(ref.id) || typeof ref.reviewId !== 'string' || !ref.reviewId) throw new Error(); parentIds.add(ref.id); }
          reviewIds.add(review.id);
        }
        if (item.status === 'accepted' && !item.reviews.some(review => review.id === item.acceptanceId && review.version === item.version && scope(review.plan) === scope(item))) throw new Error();
        if (item.status !== 'accepted' && item.acceptanceId !== null) throw new Error();
        for (const event of item.history) if (!object(event) || !(['id', 'type', 'text'] as const).every(key => typeof event[key] === 'string') || !Number.isFinite(event.at)) throw new Error();
        seen.add(item.id);
      }
      graph(state); return state;
    } catch { return fail('里程碑数据无效，原文件已保留', 500); }
  }
  private change(update: (state: State) => void) {
    const state = this.load(); update(state); graph(state);
    try { mkdirSync(dirname(this.file), { recursive: true }); atomicWrite(this.file, JSON.stringify(state, null, 2) + '\n'); }
    catch { return fail('里程碑保存失败，原记录已保留', 500); }
  }
  private item(state: State, id: string) { const item = state.items.find(item => item.id === id) ?? fail('里程碑不存在', 404); this.project(item.projectId); return item; }
  private revision(item: ProjectMilestone, value: unknown) { if (!Number.isSafeInteger(value)) fail('请提供里程碑当前修订版本'); if (item.revision !== value) fail('里程碑已变化，请刷新后重试', 409); }
  private event(item: ProjectMilestone, type: string, message: string) { item.history.push({ id: randomUUID(), type, text: message, at: this.now() }); item.revision++; item.updatedAt = this.now(); }
  private members(projectId: string) { return new Map(this.deps.workItems(projectId).filter(item => item.projectId === projectId).map(item => [item.id, item])); }
  private validateMembers(projectId: string, item: ProjectMilestonePlan) {
    const members = this.members(projectId); if (item.workItemIds.some(id => !members.has(id))) fail('成员工作项必须属于同一项目且已存在');
  }
  private workAccepted(item: ProjectWorkItemView | undefined) { return Boolean(item && item.status === 'accepted' && item.acceptanceId && !item.deliveryIssue); }
  private accepted(state: State, item: ProjectMilestone, members: Map<string, ProjectWorkItemView>, memo = new Map<string, boolean>()): boolean {
    const cached = memo.get(item.id); if (cached !== undefined) return cached;
    memo.set(item.id, false);
    if (item.status !== 'accepted' || !item.acceptanceId) return false;
    const review = item.reviews.find(review => review.id === item.acceptanceId && review.version === item.version);
    if (!review || !item.workItemIds.length || scope(review.plan) !== scope(item)) return false;
    const valid = item.workItemIds.every(id => { const member = members.get(id); return this.workAccepted(member) && review.items.some(ref => ref.id === id && ref.requirementVersion === member!.requirementVersion && ref.acceptanceId === member!.acceptanceId); }) &&
      item.dependsOn.every(id => { const parent = state.items.find(parent => parent.id === id)!; return review.upstream.some(ref => ref.id === id && ref.reviewId === parent.acceptanceId) && this.accepted(state, parent, members, memo); });
    memo.set(item.id, valid); return valid;
  }
  private view(state: State, item: ProjectMilestone, members: Map<string, ProjectWorkItemView>): ProjectMilestoneView {
    const memo = new Map<string, boolean>(); const valid = this.accepted(state, item, members, memo);
    const count = item.workItemIds.filter(id => this.workAccepted(members.get(id))).length;
    const blockedBy = item.dependsOn.map(id => state.items.find(parent => parent.id === id)!).filter(parent => !this.accepted(state, parent, members, memo)).map(parent => ({ id: parent.id, name: parent.name }));
    const ready = item.workItemIds.length > 0 && count === item.workItemIds.length && !blockedBy.length;
    const issues: string[] = [];
    if (!item.workItemIds.length) issues.push('尚未指定成员工作项，不能验收');
    for (const id of item.workItemIds) { const member = members.get(id); if (!member) issues.push('成员工作项已缺失：' + id); else if (member.status === 'cancelled') issues.push('成员已取消，请人工调整阶段范围：' + member.title); else if (!this.workAccepted(member)) issues.push('成员尚未有效验收：' + member.title); }
    if (item.status === 'accepted' && !valid) issues.push('成员验收或上游阶段已变化，旧阶段验收需复核');
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(this.now());
    const acceptanceFingerprint = createHash('sha256').update(JSON.stringify({ id: item.id, version: item.version,
      items: item.workItemIds.map(id => { const member = members.get(id); return { id, version: member?.requirementVersion ?? null, acceptanceId: member?.acceptanceId ?? null, valid: this.workAccepted(member) }; }),
      upstream: item.dependsOn.map(id => { const parent = state.items.find(parent => parent.id === id)!; return { id, reviewId: parent.acceptanceId, valid: this.accepted(state, parent, members, memo) }; }) })).digest('hex');
    return structuredClone({ ...item, effectiveStatus: item.status === 'cancelled' ? 'cancelled' : valid ? 'accepted' : item.status === 'accepted' ? 'needs_review' : ready ? 'ready' : 'planned',
      acceptanceFingerprint,
      canAccept: item.status !== 'cancelled' && !valid && ready, progress: { total: item.workItemIds.length, accepted: count, percent: item.workItemIds.length ? Math.floor(count * 100 / item.workItemIds.length) : null },
      blockedBy, issues, overdue: Boolean(item.targetDate && item.targetDate < today && !valid && item.status !== 'cancelled') });
  }
  get(id: string) { const state = this.load(); const item = this.item(state, id); return this.view(state, item, this.members(item.projectId)); }
  list(projectId: string): ProjectMilestonesOverview {
    this.project(projectId); const state = this.load(); const workItems = this.deps.workItems(projectId).filter(item => item.projectId === projectId); const members = new Map(workItems.map(item => [item.id, item]));
    const items = state.items.filter(item => item.projectId === projectId).map(item => this.view(state, item, members));
    return { items, workItems, summary: this.summarize(items) };
  }
  private summarize(items: ProjectMilestoneView[]) { const active = items.filter(item => item.status !== 'cancelled'); const accepted = active.filter(item => item.effectiveStatus === 'accepted').length; return { total: active.length, accepted, cancelled: items.length - active.length, percent: active.length ? Math.floor(accepted * 100 / active.length) : null }; }
  summary(projectId: string) { return this.list(projectId).summary; }
  hasHistory(projectId: string) { return this.load().items.some(item => item.projectId === projectId); }
  completionIssue(projectId: string): string | null { const summary = this.summary(projectId); return summary.total > summary.accepted ? '请先完成全部未取消里程碑的当前阶段验收' : null; }
  create(projectId: string, input: Record<string, unknown>) {
    this.project(projectId); const id = input.clientId === undefined ? randomUUID() : createHash('sha256').update(projectId + ':' + text(input.clientId, '创建标识', 200)).digest('hex').slice(0, 24);
    const state = this.load(); const existing = state.items.find(item => item.id === id); if (existing) return this.get(existing.id);
    const candidate = plan(input); this.validateMembers(projectId, candidate);
    const item: ProjectMilestone = { ...candidate, id, projectId, revision: 1, version: 1, status: 'planned', acceptanceId: null, reviews: [], versions: [{ version: 1, plan: structuredClone(candidate), reason: '建立阶段计划', at: this.now() }], history: [], createdAt: this.now(), updatedAt: this.now() };
    this.event(item, 'created', '建立独立里程碑，成员由明确选择确定；未开始研发或验收'); this.change(state => { state.items.push(item); }); return this.get(id);
  }
  patch(id: string, input: Record<string, unknown>) {
    this.change(state => {
      const item = this.item(state, id); this.revision(item, input.revision); if (item.status === 'cancelled') fail('请先重新打开已取消里程碑', 409);
      const candidate = plan({ ...snapshot(item), ...input }); this.validateMembers(item.projectId, candidate);
      const changed = scope(item) !== scope(candidate); let reason = '';
      if (changed) { reason = text(input.reason, '阶段范围变更原因', 2000); item.version++; item.status = 'planned'; item.acceptanceId = null; }
      Object.assign(item, candidate);
      if (changed) item.versions.push({ version: item.version, plan: snapshot(item), reason, at: this.now() });
      this.event(item, changed ? 'scope-changed' : 'schedule-updated', changed ? '阶段范围变更：' + reason : `更新阶段日期安排：${item.startDate ?? '未安排'} → ${item.targetDate ?? '未安排'}；原验收日期快照保留`);
    }); return this.get(id);
  }
  accept(id: string, input: Record<string, unknown>) {
    this.change(state => {
      const item = this.item(state, id); this.revision(item, input.revision); const members = this.members(item.projectId); const view = this.view(state, item, members);
      if (input.acceptanceFingerprint !== view.acceptanceFingerprint) fail('阶段成员或上游验收已变化，请重新核对当前交付版本', 409);
      if (!view.canAccept) fail('请先完成阶段全部成员和上游里程碑的有效验收，空阶段或已验收阶段不能重复验收', 409);
      const checked = input.checkedCriteria;
      if (!Array.isArray(checked) || checked.some(index => !Number.isSafeInteger(index) || index < 0 || index >= item.criteria.length) || new Set(checked).size !== item.criteria.length) fail('请逐条核对并勾选全部阶段验收标准');
      const review: ProjectMilestoneReview = { id: randomUUID(), version: item.version, plan: snapshot(item), note: text(input.note, '阶段验收说明', 2000), checkedCriteria: [...new Set(checked as number[])], at: this.now(),
        items: item.workItemIds.map(id => { const member = members.get(id)!; return { id, requirementVersion: member.requirementVersion, acceptanceId: member.acceptanceId! }; }),
        upstream: item.dependsOn.map(id => ({ id, reviewId: state.items.find(parent => parent.id === id)!.acceptanceId! })) };
      item.reviews.push(review); item.acceptanceId = review.id; item.status = 'accepted'; this.event(item, 'accepted', '逐条人工验收通过，已固定成员交付和上游阶段版本');
    }); return this.get(id);
  }
  act(id: string, input: Record<string, unknown>) {
    this.change(state => {
      const item = this.item(state, id); this.revision(item, input.revision);
      if (input.action !== 'cancel' && input.action !== 'reopen') fail('不支持的里程碑操作');
      if (input.action === 'reopen' && item.status !== 'cancelled' || input.action === 'cancel' && item.status === 'cancelled') fail('里程碑状态与操作不匹配', 409);
      const note = text(input.note, '操作说明', 2000); item.status = input.action === 'cancel' ? 'cancelled' : 'planned'; item.acceptanceId = null; this.event(item, String(input.action), note);
    }); return this.get(id);
  }
}
