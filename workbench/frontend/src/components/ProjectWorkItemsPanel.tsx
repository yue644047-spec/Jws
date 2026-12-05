import { useEffect, useRef, useState } from 'react';
import { studioApi } from '../api';
import type { PipelineThread } from '../types';
import type { ProjectWorkItemView, ProjectWorkItemsOverview, ProjectWorkStatus } from '../../../shared/project-manager';

const STATUS: Record<ProjectWorkStatus, string> = { planned: '待研发', in_progress: '研发中', review: '待验收', accepted: '已验收', cancelled: '已取消' };
const lines = (value: string) => value.split(/\r?\n/u).map(line => line.trim()).filter(Boolean);
const date = (value: number) => new Date(value).toLocaleString('zh-CN', { hour12: false });
type EditDraft = { revision: number; title: string; description: string; criteria: string; deliveryKind: 'implementation' | 'document'; dependsOn: string[]; milestone: string;
  targetDate: string; priority: 'high' | 'normal' | 'low'; estimatedMinutes: number; actualMinutes: number; reason: string };

export function ProjectWorkItemsPanel({ projectId, projectStatus, onOpenThread, onThreadReady, onChange, refreshKey }: {
  projectId: string; projectStatus: string; onOpenThread: (id: string) => void; onThreadReady?: (thread: PipelineThread) => void; onChange?: () => void; refreshKey?: number;
}) {
  const [data, setData] = useState<ProjectWorkItemsOverview | null>(null);
  const [selectedId, setSelectedId] = useState('');
  const [title, setTitle] = useState(''); const [description, setDescription] = useState(''); const [criteriaText, setCriteriaText] = useState('');
  const [kind, setKind] = useState<'implementation' | 'document'>('implementation'); const [milestone, setMilestone] = useState('');
  const [edit, setEdit] = useState<EditDraft | null>(null);
  const [checked, setChecked] = useState<number[]>([]); const [note, setNote] = useState(''); const [submissionId, setSubmissionId] = useState('');
  const [preview, setPreview] = useState<{ title: string; content: string } | null>(null);
  const [busy, setBusy] = useState(false); const [error, setError] = useState('');
  const clientId = useRef(crypto.randomUUID()); const alive = useRef(true);
  const load = async () => {
    const result = await studioApi.projectWorkItems(projectId);
    if (alive.current) setData(result);
    return result;
  };
  useEffect(() => {
    alive.current = true;
    void load().catch(error => { if (alive.current) setError(error instanceof Error ? error.message : '读取工作项失败'); });
    const timer = window.setInterval(() => { if (!document.hidden) void load().catch(error => { if (alive.current) setError(error instanceof Error ? error.message : '读取工作项失败'); }); }, 3000);
    return () => { alive.current = false; window.clearInterval(timer); };
  }, [projectId, refreshKey]);
  const item = data?.items.find(item => item.id === selectedId) ?? data?.items[0] ?? null;
  useEffect(() => { setEdit(null); setPreview(null); }, [item?.id]);
  useEffect(() => { setChecked(item?.status === 'accepted' ? item.reviews.find(review => review.id === item.acceptanceId)?.checkedCriteria ?? [] : []); setNote(''); setSubmissionId(item?.submission?.id ?? item?.submissions.at(-1)?.id ?? ''); setPreview(null); }, [item?.id, item?.submission?.id, item?.requirementVersion, item?.generation, item?.acceptanceId]);
  const action = async (fn: () => Promise<void>) => {
    if (busy) return; setBusy(true); setError('');
    try { await fn(); await load(); onChange?.(); }
    catch (error) { if (alive.current) { try { await load(); } catch { /* retain the prior list if refresh also fails */ } setError(error instanceof Error ? error.message : '工作项操作失败'); } }
    finally { if (alive.current) setBusy(false); }
  };
  const create = () => action(async () => {
    const result = await studioApi.createProjectWorkItem(projectId, { title, description, criteria: lines(criteriaText), deliveryKind: kind, milestone, clientId: clientId.current });
    setSelectedId(result.id); setTitle(''); setDescription(''); setCriteriaText(''); setMilestone(''); clientId.current = crypto.randomUUID();
  });
  const editItem = (value: ProjectWorkItemView) => setEdit({ revision: value.revision, title: value.title, description: value.description, criteria: value.criteria.join('\n'), deliveryKind: value.deliveryKind,
    dependsOn: [...value.dependsOn], milestone: value.milestone ?? '', targetDate: value.targetDate ?? '', priority: value.priority, estimatedMinutes: value.estimatedMinutes, actualMinutes: value.actualMinutes, reason: '' });
  const save = () => action(async () => {
    if (!item || !edit) return;
    await studioApi.updateProjectWorkItem(item.id, { ...edit, criteria: lines(edit.criteria), targetDate: edit.targetDate || null }); setEdit(null);
  });
  const act = (kind: 'stop' | 'submit' | 'accept' | 'rework' | 'cancel' | 'reopen') => action(async () => {
    if (!item) return;
    await studioApi.actProjectWorkItem(item.id, kind, { revision: item.revision, note, ...(kind === 'accept' ? { checkedCriteria: checked } : {}) });
  });
  const prepare = (start: boolean) => action(async () => {
    if (!item) return;
    const result = start ? await studioApi.startProjectWorkItem(item.id, item.revision) : await studioApi.prepareProjectWorkItem(item.id, item.revision);
    onThreadReady?.(result.thread);
  });
  const submission = item?.submissions.find(submission => submission.id === submissionId) ?? item?.submission ?? item?.submissions.at(-1) ?? null;
  const currentSubmission = Boolean(item?.submission && submission?.id === item.submission.id);
  const running = item?.execution?.status === 'running'; const ended = item?.execution?.status === 'completed';
  const closed = item?.status === 'accepted' || item?.status === 'cancelled';
  return <section className="manager-work-items" aria-label="项目工作项">
    <div className="manager-section-heading"><h3>工作项与交付验收</h3><span className="manager-muted">{data?.summary.percent === null || !data ? '尚无工作项验收进度' : `${data.summary.accepted}/${data.summary.total} 已验收 · ${data.summary.percent}%`}</span></div>
    <p className="manager-muted">完成比例按未取消工作项的有效验收计算。研发通过后，还需提交证据并逐条确认。</p>
    {data && <div className="manager-work-summary"><span>阻塞 {data.summary.blocked}</span><span>预计 {data.summary.estimatedMinutes} 分钟 · 实际 {data.summary.actualMinutes} 分钟</span>{data.summary.milestones.map(milestone => <span key={milestone.name}>{milestone.name}：{milestone.accepted}/{milestone.total}</span>)}</div>}
    {(error || data?.error) && <p className="crypto-banner error" role="alert">{error || data?.error}</p>}
    <details className="manager-edit"><summary>新增工作项</summary><div className="manager-edit-grid">
      <label className="manager-full">工作项名称<input className="input-box" value={title} maxLength={160} disabled={busy} onChange={event => setTitle(event.target.value)} /></label>
      <label className="manager-full">需求说明<textarea className="textarea-box" rows={3} value={description} maxLength={8000} disabled={busy} onChange={event => setDescription(event.target.value)} /></label>
      <label className="manager-full">验收标准（每行一条，最多 12 条）<textarea className="textarea-box" rows={3} value={criteriaText} disabled={busy} onChange={event => setCriteriaText(event.target.value)} /></label>
      <label>交付类型<select className="input-box" value={kind} disabled={busy} onChange={event => setKind(event.target.value as typeof kind)}><option value="implementation">项目文件实现</option><option value="document">文档产物</option></select></label>
      <label>里程碑分组<input className="input-box" value={milestone} maxLength={100} disabled={busy} onChange={event => setMilestone(event.target.value)} /></label>
      <div className="manager-full"><button type="button" className="btn-primary" disabled={busy || !title.trim() || !description.trim() || !lines(criteriaText).length} onClick={() => void create()}>保存工作项</button></div>
    </div></details>
    {!data?.items.length ? <p className="manager-muted">本项目还没有工作项。可以手工新增，或从项目经理的协作产物转入。</p> : <div className="manager-work-grid">
      <div className="manager-task-list" aria-label="工作项列表">{data.items.map(value => <button type="button" key={value.id} className={`manager-task${value.id === item?.id ? ' selected' : ''}`} onClick={() => setSelectedId(value.id)}>
        <span><b>{value.title}</b><small>{value.blockedBy.length ? '依赖阻塞 · ' : ''}{value.status === 'in_progress' && value.execution && !['running', 'completed'].includes(value.execution.status) ? '待继续' : STATUS[value.status]} · 需求 v{value.requirementVersion}{value.milestone ? ' · ' + value.milestone : ''}</small></span>
      </button>)}</div>
      {item && <div className="manager-work-detail">
        <div className="manager-section-heading"><h4>{item.title}</h4><span className="badge-soft">需求 v{item.requirementVersion} · {STATUS[item.status]}</span></div>
        <p style={{ whiteSpace: 'pre-wrap' }}>{item.description}</p>
        <p className="manager-muted">{item.deliveryKind === 'implementation' ? '项目文件实现' : '文档产物'}{item.targetDate ? ' · 目标 ' + item.targetDate : ''} · 预计 {item.estimatedMinutes} 分钟 · 实际 {item.actualMinutes} 分钟</p>
        {item.blockedBy.length > 0 && <p role="status" className="crypto-banner warn">等待上游验收：{item.blockedBy.map(item => item.title).join('、')}</p>}
        {item.deliveryIssue && <p className="crypto-banner warn">{item.deliveryIssue}</p>}
        {item.execution?.lastError && <p className="crypto-banner warn">研发尚未完成：{item.execution.lastError}</p>}
        <div className="manager-work-actions">
          {!closed && <button type="button" className="btn-outline" disabled={busy || !!item.blockedBy.length || !!item.execution} onClick={() => void prepare(false)}>准备研发会话</button>}
          {!closed && <button type="button" className="btn-primary" disabled={busy || !!item.blockedBy.length || running || ended || !['active', 'planned'].includes(projectStatus)} onClick={() => void prepare(true)}>{item.execution && item.execution.status !== 'idle' ? '继续未完成步骤' : '开始研发'}</button>}
          {item.execution && <button type="button" className="btn-outline" onClick={() => onOpenThread(item.execution!.threadId)}>打开研发会话</button>}
          {running && <button type="button" className="btn-danger" disabled={busy} onClick={() => void act('stop')}>停止研发</button>}
          {!closed && ended && <button type="button" className="btn-outline" disabled={busy || !!item.blockedBy.length} onClick={() => void act('submit')}>提交交付证据</button>}
          <button type="button" className="btn-outline" disabled={busy} onClick={() => editItem(item)}>编辑需求与安排</button>
        </div>
        {running && <p className="manager-muted">停止会中止会话，已发生的项目改动和产物会保留。</p>}
        {edit && <div className="manager-edit-grid">
          <label className="manager-full">修改名称<input className="input-box" value={edit.title} disabled={busy} onChange={event => setEdit({ ...edit, title: event.target.value })} /></label>
          <label className="manager-full">修改需求<textarea className="textarea-box" rows={3} value={edit.description} disabled={busy} onChange={event => setEdit({ ...edit, description: event.target.value })} /></label>
          <label className="manager-full">修改验收标准<textarea className="textarea-box" rows={3} value={edit.criteria} disabled={busy} onChange={event => setEdit({ ...edit, criteria: event.target.value })} /></label>
          <label>交付类型<select className="input-box" value={edit.deliveryKind} disabled={busy} onChange={event => setEdit({ ...edit, deliveryKind: event.target.value as EditDraft['deliveryKind'] })}><option value="implementation">项目文件实现</option><option value="document">文档产物</option></select></label>
          <label>优先级<select className="input-box" value={edit.priority} disabled={busy} onChange={event => setEdit({ ...edit, priority: event.target.value as EditDraft['priority'] })}><option value="normal">普通</option><option value="high">高</option><option value="low">低</option></select></label>
          <label>里程碑<input className="input-box" value={edit.milestone} disabled={busy} onChange={event => setEdit({ ...edit, milestone: event.target.value })} /></label>
          <label>目标日期<input className="input-box" type="date" value={edit.targetDate} disabled={busy} onChange={event => setEdit({ ...edit, targetDate: event.target.value })} /></label>
          <label>预计投入（分钟）<input className="input-box" type="number" min={0} value={edit.estimatedMinutes} disabled={busy} onChange={event => setEdit({ ...edit, estimatedMinutes: Number(event.target.value) })} /></label>
          <label>实际投入（分钟）<input className="input-box" type="number" min={0} value={edit.actualMinutes} disabled={busy} onChange={event => setEdit({ ...edit, actualMinutes: Number(event.target.value) })} /></label>
          <fieldset className="manager-full"><legend>依赖工作项（同一项目）</legend>{data.items.filter(value => value.id !== item.id).map(value => <label className="manager-work-check" key={value.id}><input type="checkbox" checked={edit.dependsOn.includes(value.id)} disabled={busy} onChange={event => setEdit({ ...edit, dependsOn: event.target.checked ? [...edit.dependsOn, value.id] : edit.dependsOn.filter(id => id !== value.id) })} />{value.title} · {STATUS[value.status]}</label>)}</fieldset>
          <label className="manager-full">需求变更原因（仅调整日期、投入等安排时可留空）<input className="input-box" value={edit.reason} disabled={busy} onChange={event => setEdit({ ...edit, reason: event.target.value })} /></label>
          <div className="manager-work-actions manager-full"><button type="button" className="btn-primary" disabled={busy} onClick={() => void save()}>保存当前版本修改</button><button type="button" className="btn-outline" disabled={busy} onClick={() => setEdit(null)}>收起编辑</button></div>
        </div>}
        {item.source && <p className="manager-muted">来自项目经理的协作产物；原需求与产物引用随研发会话保存。</p>}
        <div className="manager-work-acceptance"><h4>逐条验收标准</h4>{item.criteria.map((criterion, index) => <label className="manager-work-check" key={index}><input type="checkbox" checked={checked.includes(index)} disabled={busy || !currentSubmission || item.status !== 'review'} onChange={event => setChecked(event.target.checked ? [...checked, index] : checked.filter(value => value !== index))} />{criterion}</label>)}</div>
        {item.submissions.length > 0 && <div><label>查看交付版本<select className="select-mini" value={submission?.id ?? ''} onChange={event => { setSubmissionId(event.target.value); setPreview(null); setChecked([]); }}>{item.submissions.slice().reverse().map(submission => <option key={submission.id} value={submission.id}>需求 v{submission.requirementVersion} · {date(submission.createdAt)}</option>)}</select></label>
          {submission && <div className="manager-work-evidence">{submission.evidence.map(evidence => <button type="button" className="btn-outline" key={evidence.id} disabled={busy} onClick={() => void action(async () => {
            const result = await studioApi.projectWorkEvidence(item.id, submission.id, evidence.id); setPreview({ title: result.title, content: result.binary ? '二进制证据副本已保存；SHA-256：' + result.sha256 : result.content ?? '' });
          })}>{evidence.kind === 'artifact' ? '阶段产物' : '项目文件'} · {evidence.title}{evidence.sha256 === null ? '（已删除）' : ''}</button>)}</div>}
          {preview && <div><h4>{preview.title}</h4><pre className="manager-work-preview">{preview.content}</pre></div>}
        </div>}
        <label>验收、返工或取消说明<textarea className="textarea-box" value={note} maxLength={2000} disabled={busy} onChange={event => setNote(event.target.value)} rows={2} /></label>
        <div className="manager-work-actions">
          {item.status === 'review' && <button type="button" className="btn-green" disabled={busy || !currentSubmission || checked.length !== item.criteria.length || !note.trim()} onClick={() => void act('accept')}>确认验收通过</button>}
          {['accepted', 'review'].includes(item.status) && <button type="button" className="btn-outline" disabled={busy || running || !note.trim()} onClick={() => void act('rework')}>记录返工</button>}
          {item.status !== 'cancelled' ? <button type="button" className="btn-danger" disabled={busy || !note.trim()} onClick={() => void act('cancel')}>取消工作项</button> : <button type="button" className="btn-outline" disabled={busy || !note.trim()} onClick={() => void act('reopen')}>重新打开工作项</button>}
        </div>
        <details><summary>需求版本、验收与过程记录</summary>
          {item.executions.slice().reverse().map(execution => <p key={execution.threadId}>需求 v{execution.requirementVersion} · {date(execution.createdAt)} · <button type="button" className="link-btn" disabled={busy} onClick={() => void action(async () => {
            const thread = await studioApi.readThread(execution.threadId);
            if (thread.projectId !== item.projectId) throw new Error('历史会话不属于当前项目');
            onThreadReady?.(thread); onOpenThread(thread.id);
          })}>打开该版研发会话</button></p>)}
          {item.requirements.slice().reverse().map(requirement => <div className="hmr-row" key={requirement.version}><b>需求 v{requirement.version} · {date(requirement.at)}</b><p>{requirement.reason}</p><p style={{ whiteSpace: 'pre-wrap' }}>{requirement.description}</p></div>)}
          {item.reviews.slice().reverse().map(review => <p key={review.id}>{date(review.at)} · 需求 v{review.requirementVersion} · {review.decision === 'accepted' ? '用户验收通过' : '用户要求返工'}：{review.note}</p>)}
          {item.history.slice(-20).reverse().map(event => <p key={event.id}>{date(event.at)} · {event.text}</p>)}
        </details>
      </div>}
    </div>}
  </section>;
}
