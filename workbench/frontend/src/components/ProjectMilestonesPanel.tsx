import { useEffect, useRef, useState } from 'react';
import { studioApi } from '../api';
import type { ProjectMilestoneView, ProjectMilestonesOverview, ProjectWorkItemView } from '../../../shared/project-manager';

const STATUS: Record<ProjectMilestoneView['effectiveStatus'], string> = { planned: '待推进', ready: '待阶段验收', accepted: '已验收', needs_review: '需重新验收', cancelled: '已取消' };
const WORK_STATUS: Record<ProjectWorkItemView['status'], string> = { planned: '待研发', in_progress: '研发中', review: '待验收', accepted: '已验收', cancelled: '已取消' };
const lines = (value: string) => value.split(/\r?\n/u).map(line => line.trim()).filter(Boolean);
const time = (at: number) => new Date(at).toLocaleString('zh-CN', { hour12: false });
type PlanDraft = { name: string; goal: string; criteria: string; workItemIds: string[]; dependsOn: string[]; startDate: string; targetDate: string };
type EditDraft = PlanDraft & { revision: number; reason: string; baseline: PlanDraft };
const emptyDraft = (): PlanDraft => ({ name: '', goal: '', criteria: '', workItemIds: [], dependsOn: [], startDate: '', targetDate: '' });
const body = (draft: PlanDraft) => ({ name: draft.name, goal: draft.goal, criteria: lines(draft.criteria), workItemIds: draft.workItemIds, dependsOn: draft.dependsOn, startDate: draft.startDate || null, targetDate: draft.targetDate || null });
const changedBody = (draft: EditDraft) => {
  const before = body(draft.baseline); const after = body(draft);
  return Object.fromEntries((Object.keys(after) as Array<keyof typeof after>).filter(key => JSON.stringify(before[key]) !== JSON.stringify(after[key])).map(key => [key, after[key]]));
};

function PlanFields({ draft, onChange, workItems, milestones, disabled, editing = false, currentId }: {
  draft: PlanDraft; onChange: (patch: Partial<PlanDraft>) => void; workItems: ProjectWorkItemView[];
  milestones: ProjectMilestoneView[]; disabled: boolean; editing?: boolean; currentId?: string;
}) {
  const prefix = editing ? '修改' : '';
  const toggle = (values: string[], id: string, checked: boolean) => checked ? [...new Set([...values, id])] : values.filter(value => value !== id);
  return <div className="manager-edit-grid manager-milestone-fields">
    <label className="manager-full">{prefix}里程碑名称<input className="input-box" maxLength={160} value={draft.name} disabled={disabled} onChange={event => onChange({ name: event.target.value })} /></label>
    <label className="manager-full">{prefix}阶段目标<textarea className="textarea-box" maxLength={8000} rows={3} value={draft.goal} disabled={disabled} onChange={event => onChange({ goal: event.target.value })} /></label>
    <label className="manager-full">{prefix}阶段验收标准（每行一条）<textarea className="textarea-box" rows={3} value={draft.criteria} disabled={disabled} onChange={event => onChange({ criteria: event.target.value })} /></label>
    <label>{prefix}计划开始日期<input className="input-box" type="date" value={draft.startDate} disabled={disabled} onChange={event => onChange({ startDate: event.target.value })} /></label>
    <label>{prefix}目标完成日期<input className="input-box" type="date" value={draft.targetDate} disabled={disabled} onChange={event => onChange({ targetDate: event.target.value })} /></label>
    <fieldset className="manager-full manager-milestone-members"><legend>{editing ? '修改阶段成员' : '纳入阶段的工作项'}</legend>
      {!workItems.length && <p className="manager-muted">项目还没有工作项。可以先记录阶段计划，关联工作项后再验收。</p>}
      {workItems.map(item => <label className="manager-work-check" key={item.id}><input type="checkbox" checked={draft.workItemIds.includes(item.id)} disabled={disabled} onChange={event => onChange({ workItemIds: toggle(draft.workItemIds, item.id, event.target.checked) })} />{item.title} · {WORK_STATUS[item.status]}{item.deliveryIssue ? ' · 验收需复核' : ''}</label>)}
      {draft.workItemIds.filter(id => !workItems.some(item => item.id === id)).map(id => <label className="manager-work-check" key={id}><input type="checkbox" checked disabled={disabled} onChange={() => onChange({ workItemIds: draft.workItemIds.filter(value => value !== id) })} />工作项暂不可用 · {id}</label>)}
    </fieldset>
    <fieldset className="manager-full manager-milestone-members"><legend>{editing ? '修改阶段依赖' : '依赖的上游里程碑'}</legend>
      {!milestones.some(item => item.id !== currentId) && <p className="manager-muted">暂无其他里程碑，可独立安排。</p>}
      {milestones.filter(item => item.id !== currentId).map(item => <label className="manager-work-check" key={item.id}><input type="checkbox" checked={draft.dependsOn.includes(item.id)} disabled={disabled} onChange={event => onChange({ dependsOn: toggle(draft.dependsOn, item.id, event.target.checked) })} />{item.name} · {STATUS[item.effectiveStatus]}</label>)}
      {draft.dependsOn.filter(id => !milestones.some(item => item.id === id)).map(id => <label className="manager-work-check" key={id}><input type="checkbox" checked disabled={disabled} onChange={() => onChange({ dependsOn: draft.dependsOn.filter(value => value !== id) })} />里程碑暂不可用 · {id}</label>)}
    </fieldset>
  </div>;
}

export function ProjectMilestonesPanel({ projectId, onChange, refreshKey }: { projectId: string; onChange?: () => void; refreshKey?: number }) {
  const [data, setData] = useState<ProjectMilestonesOverview | null>(null);
  const [selectedId, setSelectedId] = useState('');
  const [draft, setDraft] = useState<PlanDraft>(emptyDraft);
  const [edit, setEdit] = useState<EditDraft | null>(null);
  const [checked, setChecked] = useState<number[]>([]); const [note, setNote] = useState('');
  const [reviewFingerprint, setReviewFingerprint] = useState('');
  const [busy, setBusy] = useState(false); const [error, setError] = useState(''); const [loadError, setLoadError] = useState('');
  const alive = useRef(true); const working = useRef(false); const requestId = useRef(0); const clientId = useRef(crypto.randomUUID());
  const load = async () => {
    const id = ++requestId.current; const result = await studioApi.projectMilestones(projectId);
    if (alive.current && id === requestId.current) { setData(result); setLoadError(''); }
    return result;
  };
  useEffect(() => {
    alive.current = true;
    const refresh = () => { void load().catch(error => { if (alive.current) setLoadError(error instanceof Error ? error.message : '读取里程碑失败'); }); };
    refresh(); const timer = window.setInterval(() => { if (!document.hidden) refresh(); }, 3000);
    return () => { alive.current = false; window.clearInterval(timer); };
  }, [projectId, refreshKey]);
  const item = data?.items.find(item => item.id === selectedId) ?? data?.items[0] ?? null;
  useEffect(() => { setEdit(null); setError(''); }, [item?.id]);
  useEffect(() => {
    const latest = item?.reviews.find(review => review.id === item.acceptanceId);
    setReviewFingerprint(item?.acceptanceFingerprint ?? '');
    setChecked(item?.effectiveStatus === 'accepted' ? latest?.checkedCriteria ?? [] : []); setNote('');
  }, [item?.id, item?.version, item?.effectiveStatus, item?.acceptanceId, item?.acceptanceFingerprint]);
  const action = async (fn: () => Promise<void>) => {
    if (working.current) return; working.current = true; setBusy(true); setError('');
    try { await fn(); await load(); onChange?.(); }
    catch (error) { if (alive.current) { try { await load(); } catch { /* Keep the last readable plan if refresh also fails. */ } setError(error instanceof Error ? error.message : '里程碑操作失败'); } }
    finally { working.current = false; if (alive.current) setBusy(false); }
  };
  const create = () => action(async () => {
    const result = await studioApi.createProjectMilestone(projectId, { ...body(draft), clientId: clientId.current });
    if (alive.current) { setSelectedId(result.id); setDraft(emptyDraft()); clientId.current = crypto.randomUUID(); }
  });
  const editItem = (value: ProjectMilestoneView) => {
    const plan: PlanDraft = { name: value.name, goal: value.goal, criteria: value.criteria.join('\n'), workItemIds: [...value.workItemIds], dependsOn: [...value.dependsOn], startDate: value.startDate ?? '', targetDate: value.targetDate ?? '' };
    setEdit({ ...plan, baseline: structuredClone(plan), revision: value.revision, reason: '' });
  };
  const save = () => action(async () => {
    if (!item || !edit) return;
    const changes = changedBody(edit);
    if (Object.keys(changes).length) await studioApi.updateProjectMilestone(item.id, { ...changes, revision: edit.revision, reason: edit.reason });
    if (alive.current) setEdit(null);
  });
  const act = (kind: 'accept' | 'cancel' | 'reopen') => action(async () => {
    if (!item) return;
    if (kind === 'accept' && reviewFingerprint !== item.acceptanceFingerprint) throw new Error('阶段验收依据已变化，请重新核对标准和成员交付。');
    await studioApi.actProjectMilestone(item.id, kind, { revision: item.revision, note, ...(kind === 'accept' ? { checkedCriteria: checked, acceptanceFingerprint: reviewFingerprint } : {}) });
  });
  const titleFor = (id: string) => data?.workItems.find(item => item.id === id)?.title ?? id;
  return <section className="manager-work-items manager-milestones" aria-label="独立里程碑计划">
    <div className="manager-section-heading"><h3>里程碑计划与阶段验收</h3><span className="manager-muted">{!data || data.summary.percent === null ? '尚无阶段验收进度' : `${data.summary.accepted}/${data.summary.total} 已验收 · ${data.summary.percent}%`}</span></div>
    <p className="manager-muted">明确阶段目标、日期和成员工作项，再按阶段标准人工验收。同名分组不会自动纳入；阶段依赖用于规划和验收，工作项研发仍按自身依赖推进。</p>
    {(error || loadError) && <p role="alert" className="crypto-banner error">{error || loadError}</p>}
    <details className="manager-edit"><summary>新增里程碑</summary>
      <PlanFields draft={draft} onChange={patch => setDraft(previous => ({ ...previous, ...patch }))} workItems={data?.workItems ?? []} milestones={data?.items ?? []} disabled={busy} />
      <div className="manager-work-actions"><button type="button" className="btn-primary" disabled={busy || !draft.name.trim() || !draft.goal.trim() || !lines(draft.criteria).length} onClick={() => void create()}>保存里程碑计划</button></div>
    </details>
    {!data?.items.length ? <p className="manager-muted">本项目还没有独立里程碑。现有工作项的里程碑分组仍可继续使用。</p> : <div className="manager-work-grid">
      <div className="manager-task-list" aria-label="里程碑列表">{data.items.map(value => <button type="button" key={value.id} className={`manager-task${value.id === item?.id ? ' selected' : ''}`} onClick={() => setSelectedId(value.id)}><span><b>{value.name}</b><small>{STATUS[value.effectiveStatus]} · 计划 v{value.version}{value.overdue ? ' · 已逾期' : ''}</small><small>{value.progress.accepted}/{value.progress.total} 项工作有效验收</small></span></button>)}</div>
      {item && <div className="manager-work-detail">
        <div className="manager-section-heading"><h4>{item.name}</h4><span className="badge-soft">计划 v{item.version} · {STATUS[item.effectiveStatus]}</span></div>
        <p style={{ whiteSpace: 'pre-wrap' }}>{item.goal}</p>
        <p className="manager-muted">{item.startDate ? '计划开始 ' + item.startDate : '尚未安排开始日期'} · {item.targetDate ? '目标完成 ' + item.targetDate : '尚未安排完成日期'}{item.overdue ? ' · 已逾期' : ''}</p>
        <p className="manager-muted">阶段依赖：{item.dependsOn.length ? item.dependsOn.map(id => { const upstream = data.items.find(value => value.id === id); return upstream ? `${upstream.name} · ${STATUS[upstream.effectiveStatus]}` : `里程碑暂不可用（${id}）`; }).join('、') : '无'}</p>
        <div className="manager-work-summary"><span>工作项 {item.progress.accepted}/{item.progress.total} 有效验收{item.progress.percent === null ? '' : ` · ${item.progress.percent}%`}</span></div>
        {item.blockedBy.length > 0 && <p role="status" className="crypto-banner warn">等待上游阶段验收：{item.blockedBy.map(value => value.name).join('、')}</p>}
        {item.issues.map((issue, index) => <p className="crypto-banner warn" key={index}>{issue}</p>)}
        <div className="manager-work-actions"><button type="button" className="btn-outline" disabled={busy || item.status === 'cancelled'} onClick={() => editItem(item)}>编辑里程碑计划</button></div>
        {edit && <div className="manager-milestone-edit">
          {edit.revision !== item.revision && <div className="crypto-banner warn"><p>该里程碑已有更新，当前编辑草稿仍保留。请核对上方最新计划后继续。</p><div className="manager-work-actions"><button type="button" className="btn-outline" disabled={busy} onClick={() => editItem(item)}>载入最新内容</button><button type="button" className="btn-outline" disabled={busy} onClick={() => setEdit({ ...edit, revision: item.revision })}>核对后保留草稿重试</button></div></div>}
          <PlanFields draft={edit} onChange={patch => setEdit(previous => previous ? { ...previous, ...patch } : previous)} workItems={data.workItems} milestones={data.items} disabled={busy} editing currentId={item.id} />
          <label>阶段范围变更原因<input className="input-box" maxLength={2000} value={edit.reason} disabled={busy} onChange={event => setEdit({ ...edit, reason: event.target.value })} /></label>
          <p className="manager-muted">修改名称、目标、标准、成员或依赖需记录原因，重新核对阶段验收。仅调整日期时可留空。</p>
          <div className="manager-work-actions"><button type="button" className="btn-primary" disabled={busy} onClick={() => void save()}>保存阶段计划修改</button><button type="button" className="btn-outline" disabled={busy} onClick={() => setEdit(null)}>收起阶段编辑</button></div>
        </div>}
        <div><h4>阶段成员工作项</h4>{!item.workItemIds.length ? <p className="manager-muted">尚未纳入工作项，不计算阶段工作进度，也不能验收。</p> : <ul className="manager-milestone-work-list">{item.workItemIds.map(id => {
          const work = data.workItems.find(value => value.id === id);
          return <li key={id}>{work?.title ?? '工作项暂不可用'} · {work ? WORK_STATUS[work.status] : id}{work?.deliveryIssue ? ' · 验收需复核' : ''}{work ? ` · 需求 v${work.requirementVersion}` : ''}</li>;
        })}</ul>}</div>
        <div className="manager-work-acceptance"><h4>阶段逐条验收标准</h4>{item.criteria.map((criterion, index) => <label className="manager-work-check" key={index}><input type="checkbox" checked={checked.includes(index)} disabled={busy || !item.canAccept || reviewFingerprint !== item.acceptanceFingerprint} onChange={event => setChecked(event.target.checked ? [...checked, index] : checked.filter(value => value !== index))} />{criterion}</label>)}</div>
        <label>阶段验收或取消说明<textarea className="textarea-box" value={note} rows={2} maxLength={2000} disabled={busy} onChange={event => setNote(event.target.value)} /></label>
        <div className="manager-work-actions">
          {item.status !== 'cancelled' && item.effectiveStatus !== 'accepted' && <button type="button" className="btn-green" disabled={busy || !item.canAccept || reviewFingerprint !== item.acceptanceFingerprint || checked.length !== item.criteria.length || !note.trim()} onClick={() => void act('accept')}>确认阶段验收通过</button>}
          {item.status === 'cancelled' ? <button type="button" className="btn-outline" disabled={busy || !note.trim()} onClick={() => void act('reopen')}>重新打开里程碑</button> : <button type="button" className="btn-danger" disabled={busy || !note.trim()} onClick={() => void act('cancel')}>取消里程碑</button>}
        </div>
        <details><summary>阶段验收与计划历史</summary>
          {item.versions.slice().reverse().map(snapshot => <div className="hmr-row" key={snapshot.version}>
            <b>计划 v{snapshot.version} · {time(snapshot.at)}</b><p>{snapshot.reason}</p>
            <h4>{snapshot.plan.name}</h4><p style={{ whiteSpace: 'pre-wrap' }}>{snapshot.plan.goal}</p>
            <p className="manager-muted">版本形成时的日期：{snapshot.plan.startDate ?? '未安排开始'} → {snapshot.plan.targetDate ?? '未安排完成'}</p>
            <ul>{snapshot.plan.criteria.map((criterion, index) => <li key={index}>{criterion}</li>)}</ul>
            <p className="manager-muted">成员工作项：{snapshot.plan.workItemIds.length ? snapshot.plan.workItemIds.map(id => `${titleFor(id)}（${id}）`).join('、') : '未关联'}</p>
            <p className="manager-muted">上游阶段：{snapshot.plan.dependsOn.length ? snapshot.plan.dependsOn.map(id => `${data.items.find(value => value.id === id)?.name ?? id}（${id}）`).join('、') : '无'}</p>
          </div>)}
          {item.reviews.slice().reverse().map(review => <div className="hmr-row" key={review.id}><b>{time(review.at)} · 计划 v{review.version} · 用户验收通过</b><p>{review.note}</p><details><summary>查看本次验收范围</summary><p>{review.plan.name}：{review.plan.goal}</p><p>{review.plan.startDate ?? '未安排开始'} → {review.plan.targetDate ?? '未安排完成'}</p><ul>{review.plan.criteria.map((criterion, index) => <li key={index}>{criterion}</li>)}</ul><ul>{review.items.map(value => <li key={value.id}>{titleFor(value.id)} · 需求 v{value.requirementVersion} · 验收 {value.acceptanceId}</li>)}</ul><p className="manager-muted">上游阶段引用：{review.upstream.length ? review.upstream.map(value => `${data.items.find(item => item.id === value.id)?.name ?? value.id} · ${value.reviewId}`).join('、') : '无'}</p></details></div>)}
          {item.history.slice(-30).reverse().map(event => <p key={event.id}>{time(event.at)} · {event.text}</p>)}
        </details>
      </div>}
    </div>}
  </section>;
}
