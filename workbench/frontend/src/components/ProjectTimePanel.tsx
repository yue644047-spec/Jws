import { useEffect, useRef, useState } from 'react';
import { studioApi } from '../api';
import type { ProjectTimeEntry, ProjectTimeOverview, ProjectWorkItemView } from '../../../shared/project-manager';
import { formatProjectTimeInput as inputTime, parseProjectTimeInput } from '../../../shared/project-time-date';

type ManualDraft = { workItemId: string; startText: string; endText: string; note: string };
type EditDraft = ManualDraft & { revision: number; reason: string; baseline: ManualDraft };
const STATUS: Record<ProjectTimeEntry['status'], string> = { draft: '待核对', confirmed: '已确认', void: '已作废' };
const EVENTS: Record<string, string> = { created: '建立补记', finished: '结束计时', corrected: '更正明细', confirm: '确认投入', void: '作废明细', reopen: '恢复待核对' };
const blank = (): ManualDraft => ({ workItemId: '', startText: '', endText: '', note: '' });
const duration = (seconds: number) => {
  const value = Math.max(0, Math.floor(seconds)); const hours = Math.floor(value / 3600); const minutes = Math.floor(value % 3600 / 60); const rest = value % 60;
  return `${hours ? hours + ' 小时 ' : ''}${minutes} 分 ${rest} 秒`;
};
const time = (value: number) => new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).format(value);
const timestamp = (value: string) => {
  const result = parseProjectTimeInput(value);
  if (result === null) throw new Error('请填写有效且可唯一定位的上海时间；历史夏令时中不存在或重复的本地时间不能直接保存。');
  return result;
};
const payload = (draft: ManualDraft) => ({ workItemId: draft.workItemId || null, startAt: timestamp(draft.startText), endAt: timestamp(draft.endText), note: draft.note });
const seconds = (segments: ProjectTimeEntry['segments']) => segments.reduce((sum, segment) => sum + Math.max(0, segment.endAt - segment.startAt), 0) / 1000;

function WorkChoice({ value, onChange, workItems, disabled, label }: { value: string; onChange: (value: string) => void; workItems: ProjectWorkItemView[]; disabled: boolean; label: string }) {
  return <label>{label}<select className="input-box" value={value} disabled={disabled} onChange={event => onChange(event.target.value)}>
    <option value="">项目公共工作</option>{workItems.map(item => <option value={item.id} key={item.id} disabled={item.status === 'cancelled' && item.id !== value}>{item.title}{item.status === 'cancelled' ? '（已取消）' : ''}</option>)}
    {value && !workItems.some(item => item.id === value) && <option value={value}>工作项暂不可用 · {value}</option>}
  </select></label>;
}

function ManualFields({ draft, onChange, workItems, disabled, editing = false }: { draft: ManualDraft; onChange: (patch: Partial<ManualDraft>) => void; workItems: ProjectWorkItemView[]; disabled: boolean; editing?: boolean }) {
  const prefix = editing ? '修改' : '补记';
  return <div className="manager-edit-grid manager-time-fields">
    <WorkChoice label={`${prefix}关联工作项`} value={draft.workItemId} onChange={workItemId => onChange({ workItemId })} workItems={workItems} disabled={disabled} />
    <label>{prefix}开始时间（上海时区）<input className="input-box" type="datetime-local" step={0.001} value={draft.startText} disabled={disabled} onChange={event => onChange({ startText: event.target.value })} /></label>
    <label>{prefix}结束时间（上海时区）<input className="input-box" type="datetime-local" step={0.001} value={draft.endText} disabled={disabled} onChange={event => onChange({ endText: event.target.value })} /></label>
    <p className="manager-full manager-muted">时间按 Asia/Shanghai 解释；历史夏令时可能出现缺失或重复的本地时间，无法唯一定位时不会保存。</p>
    <label className="manager-full">{prefix}工作说明<textarea className="textarea-box" value={draft.note} maxLength={2000} rows={2} disabled={disabled} onChange={event => onChange({ note: event.target.value })} /></label>
  </div>;
}

export function ProjectTimePanel({ projectId, onChange, refreshKey }: { projectId: string; onChange?: () => void; refreshKey?: number }) {
  const [data, setData] = useState<ProjectTimeOverview | null>(null); const [selectedId, setSelectedId] = useState('');
  const [draft, setDraft] = useState<ManualDraft>(blank); const [edit, setEdit] = useState<EditDraft | null>(null);
  const [timerWorkItemId, setTimerWorkItemId] = useState(''); const [timerNote, setTimerNote] = useState(''); const [timerActionNote, setTimerActionNote] = useState('');
  const [timerRevision, setTimerRevision] = useState<number | null>(null);
  const [actionNote, setActionNote] = useState(''); const [reviewed, setReviewed] = useState(false); const [reviewRevision, setReviewRevision] = useState<number | null>(null);
  const [busy, setBusy] = useState(false); const [error, setError] = useState(''); const [loadError, setLoadError] = useState(''); const [notice, setNotice] = useState('');
  const [, setTick] = useState(0); const syncClock = useRef({ now: 0, performanceAt: 0 });
  const alive = useRef(true); const working = useRef(false); const requests = useRef(0); const manualClientId = useRef(crypto.randomUUID()); const timerClientId = useRef(crypto.randomUUID());
  const load = async () => {
    const id = ++requests.current; const result = await studioApi.projectTime(projectId);
    if (alive.current && id === requests.current) { setData(result); setLoadError(''); syncClock.current = { now: result.now, performanceAt: performance.now() }; }
    return result;
  };
  useEffect(() => {
    alive.current = true; const refresh = () => { void load().catch(error => { if (alive.current) setLoadError(error instanceof Error ? error.message : '读取投入台账失败'); }); };
    refresh(); const poll = window.setInterval(() => { if (!document.hidden) refresh(); }, 3000); const clock = window.setInterval(() => setTick(value => value + 1), 1000);
    return () => { alive.current = false; window.clearInterval(poll); window.clearInterval(clock); };
  }, [projectId, refreshKey]);
  const entries = [...(data?.entries ?? [])].sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id));
  const item = entries.find(entry => entry.id === selectedId) ?? entries[0] ?? null;
  const timer = data?.timer ?? null; const ownTimer = timer?.projectId === projectId ? timer : null;
  useEffect(() => { setEdit(null); }, [item?.id]);
  useEffect(() => { setActionNote(''); setReviewed(false); setReviewRevision(item?.revision ?? null); }, [item?.id, item?.revision]);
  useEffect(() => { setTimerActionNote(''); setTimerRevision(timer?.revision ?? null); }, [timer?.id, timer?.revision]);
  const workTitle = (id: string | null) => id ? data?.workItems.find(item => item.id === id)?.title ?? `工作项 ${id}` : '项目公共工作';
  const action = async (fn: () => Promise<void>) => {
    if (working.current) return; working.current = true; setBusy(true); setError(''); setNotice('');
    try { await fn(); await load(); onChange?.(); }
    catch (error) { if (alive.current) { try { await load(); } catch { /* Retain the last readable overview and the user's drafts. */ } setError(error instanceof Error ? error.message : '投入记录操作失败'); } }
    finally { working.current = false; if (alive.current) setBusy(false); }
  };
  const create = () => action(async () => {
    const result = await studioApi.createTimeEntry(projectId, { ...payload(draft), clientId: manualClientId.current });
    if (alive.current) { setSelectedId(result.id); setDraft(blank()); manualClientId.current = crypto.randomUUID(); setNotice('补记已保存为待核对明细，确认后才计入投入汇总。'); }
  });
  const editItem = (entry: ProjectTimeEntry) => {
    const segment = entry.segments[0]; if (!segment) return;
    const baseline: ManualDraft = { workItemId: entry.workItemId ?? '', startText: inputTime(segment.startAt), endText: inputTime(segment.endAt), note: entry.note };
    setEdit({ ...baseline, revision: entry.revision, reason: '', baseline: structuredClone(baseline) });
  };
  const save = () => action(async () => {
    if (!item || !edit) return;
    const before = payload(edit.baseline); const after = payload(edit);
    const changes = Object.fromEntries((Object.keys(after) as Array<keyof typeof after>).filter(key => before[key] !== after[key]).map(key => [key, after[key]]));
    const changed = Object.keys(changes).length > 0;
    if (changed) await studioApi.updateTimeEntry(item.id, { ...changes, revision: edit.revision, reason: edit.reason });
    if (alive.current) { setEdit(null); setNotice(changed ? '修改已保存，记录需重新核对后确认。' : '明细内容未改变，原记录保留。'); }
  });
  const actEntry = (kind: 'confirm' | 'void' | 'reopen') => action(async () => {
    if (!item) return;
    if (reviewRevision !== item.revision) throw new Error('明细已更新，请重新核对当前时间范围。');
    if (kind === 'confirm' && !reviewed) throw new Error('请先核对并勾选当前时间范围。');
    await studioApi.actTimeEntry(item.id, kind, { revision: reviewRevision, note: actionNote });
    if (alive.current) setNotice(kind === 'confirm' ? '本条明细已确认并计入投入汇总。' : kind === 'void' ? '本条明细已作废，原始时间和历史保留。' : '本条明细已恢复为待核对状态。');
  });
  const startTimer = () => action(async () => {
    await studioApi.startProjectTimer(projectId, { workItemId: timerWorkItemId || null, note: timerNote, clientId: timerClientId.current });
    if (alive.current) { timerClientId.current = crypto.randomUUID(); setTimerNote(''); setNotice('已开始计时，结束后仍需核对明细。'); }
  });
  const actTimer = (kind: 'pause' | 'resume' | 'finish' | 'discard') => action(async () => {
    if (!ownTimer || timerRevision !== ownTimer.revision) throw new Error('计时状态已变化，请查看最新状态后重试。');
    const result = await studioApi.actProjectTimer(ownTimer.id, kind, { revision: timerRevision, note: timerActionNote });
    if (alive.current) { if (kind === 'finish') {
      setSelectedId(result && typeof result === 'object' && 'id' in result && typeof result.id === 'string' ? result.id : '');
      setNotice('本次计时已生成待核对明细，尚未计入确认投入。');
    } else if (kind === 'discard') setNotice('本次计时已放弃，操作记录保留。'); }
  });
  const estimatedNow = syncClock.current.now + Math.max(0, performance.now() - syncClock.current.performanceAt);
  const timerSeconds = ownTimer ? seconds(ownTimer.segments) + (ownTimer.state === 'running' && ownTimer.activeSince !== null ? Math.max(0, Math.min(estimatedNow, ownTimer.checkpointAt + 120000) - ownTimer.activeSince) / 1000 : 0) : 0;
  return <section className="manager-work-items manager-time" aria-label="项目投入与计时">
    <div className="manager-section-heading"><h3>项目投入与计时</h3><span className="manager-muted">已确认 {duration(data?.summary.confirmedSeconds ?? 0)}</span></div>
    <p className="manager-muted">记录你明确开始的工作时间，或补记实际投入。计时结束和人工补记先保存为待核对明细，确认后才计入汇总。</p>
    {data && <div className="manager-work-summary"><span>待核对 {duration(data.summary.draftSeconds)}</span><span>原累计填报 {data.summary.legacyMinutes} 分钟（单独保留，不并入明细）</span></div>}
    {(error || loadError) && <p role="alert" className="crypto-banner error">{error || loadError}</p>}
    {data?.error && <p role="alert" className="crypto-banner warn">{data.error}</p>}
    {notice && <p role="status" className="manager-muted">{notice}</p>}
    <section className="manager-time-timer" aria-label="当前计时">
      <h4>当前计时</h4>
      {!timer ? <>
        <div className="manager-edit-grid manager-time-fields"><WorkChoice label="计时关联工作项" value={timerWorkItemId} onChange={setTimerWorkItemId} workItems={data?.workItems ?? []} disabled={busy} />
          <label className="manager-full">计时工作说明<input className="input-box" value={timerNote} maxLength={2000} disabled={busy} onChange={event => setTimerNote(event.target.value)} /></label></div>
        <button type="button" className="btn-primary" disabled={busy || !data || !timerNote.trim()} onClick={() => void startTimer()}>开始项目计时</button>
      </> : !ownTimer ? <p role="status" className="crypto-banner warn">另一项目正在保留计时记录：{timer.projectId}。请回到该项目结束或放弃后，再开启新计时。</p> : <>
        <div className="manager-section-heading"><b>{ownTimer.state === 'running' ? '计时中' : ownTimer.state === 'paused' ? '已暂停' : '中断后待核对'} · {workTitle(ownTimer.workItemId)}</b><span className="manager-time-clock">{duration(timerSeconds)}</span></div>
        <p className="manager-muted">{ownTimer.note || '尚未填写工作说明'} · 已保存至 {time(ownTimer.checkpointAt)}</p>
        {ownTimer.state === 'recovery' && <p role="status" className="crypto-banner warn">计时曾中断，已保留至上次保存点。休眠、服务离线和未核对的断档时间不会自动计入，可继续计时或结束后核对。</p>}
        <p className="manager-muted">运行中的时长为估计值；后台定期保存检查点。只有核对并确认明细后，才会更新上方已确认投入。</p>
        <label>计时操作说明<input className="input-box" value={timerActionNote} maxLength={2000} disabled={busy} onChange={event => setTimerActionNote(event.target.value)} /></label>
        <div className="manager-work-actions">
          {ownTimer.state === 'running' ? <button type="button" className="btn-outline" disabled={busy || !timerActionNote.trim() || timerRevision !== ownTimer.revision} onClick={() => void actTimer('pause')}>暂停计时</button> : <button type="button" className="btn-primary" disabled={busy || !timerActionNote.trim() || timerRevision !== ownTimer.revision} onClick={() => void actTimer('resume')}>继续计时</button>}
          <button type="button" className="btn-outline" disabled={busy || !timerActionNote.trim() || timerRevision !== ownTimer.revision} onClick={() => void actTimer('finish')}>结束并生成待核对明细</button>
          <button type="button" className="btn-danger" disabled={busy || !timerActionNote.trim() || timerRevision !== ownTimer.revision} onClick={() => void actTimer('discard')}>放弃本次计时</button>
        </div>
        <details><summary>查看已保存计时区间</summary>{ownTimer.segments.length ? <ul className="manager-time-segments">{ownTimer.segments.map((segment, index) => <li key={index}>{time(segment.startAt)} → {time(segment.endAt)}</li>)}</ul> : <p className="manager-muted">尚无已结束的计时区间。</p>}</details>
      </>}
    </section>
    <details className="manager-edit"><summary>补记项目投入</summary>
      <ManualFields draft={draft} onChange={patch => setDraft(previous => ({ ...previous, ...patch }))} workItems={data?.workItems ?? []} disabled={busy} />
      <div className="manager-work-actions"><button type="button" className="btn-primary" disabled={busy || !draft.startText || !draft.endText || !draft.note.trim()} onClick={() => void create()}>保存补记为待核对明细</button></div>
    </details>
    {!entries.length ? <p className="manager-muted">尚无投入明细。工作项原有的累计分钟记录仍保留。</p> : <div className="manager-work-grid">
      <div className="manager-task-list" aria-label="投入明细列表">{entries.map(entry => <button type="button" className={`manager-task${entry.id === item?.id ? ' selected' : ''}`} key={entry.id} onClick={() => setSelectedId(entry.id)}><span><b>{entry.note || workTitle(entry.workItemId)}</b><small>{STATUS[entry.status]} · {entry.source === 'timer' ? '计时记录' : '人工补记'} · {duration(seconds(entry.segments))}</small></span></button>)}</div>
      {item && <div className="manager-work-detail">
        <div className="manager-section-heading"><h4>{workTitle(item.workItemId)}</h4><span className="badge-soft">{STATUS[item.status]} · {item.source === 'timer' ? '计时记录' : '人工补记'}</span></div>
        <p style={{ whiteSpace: 'pre-wrap' }}>{item.note}</p><p className="manager-muted">本条时长 {duration(seconds(item.segments))} · 修订 {item.revision}</p>
        <ul className="manager-time-segments">{item.segments.map((segment, index) => <li key={index}>{time(segment.startAt)} → {time(segment.endAt)}</li>)}</ul>
        {item.source === 'manual' && item.status !== 'void' && <button type="button" className="btn-outline" disabled={busy} onClick={() => editItem(item)}>修改补记明细</button>}
        {item.source === 'timer' && <p className="manager-muted">计时区间原样保留；需要更正时，可填写原因作废，再按实际时间补记。</p>}
        {edit && <div className="manager-time-edit">
          {edit.revision !== item.revision && <div className="crypto-banner warn"><p>这条记录已有更新，编辑草稿仍保留。请核对上方当前时间和工作说明。</p><div className="manager-work-actions"><button type="button" className="btn-outline" disabled={busy} onClick={() => editItem(item)}>载入最新明细</button><button type="button" className="btn-outline" disabled={busy} onClick={() => setEdit({ ...edit, revision: item.revision })}>核对后保留修改重试</button></div></div>}
          <ManualFields draft={edit} onChange={patch => setEdit(previous => previous ? { ...previous, ...patch } : previous)} workItems={data?.workItems ?? []} disabled={busy} editing />
          <label>明细更正原因<input className="input-box" value={edit.reason} maxLength={2000} disabled={busy} onChange={event => setEdit({ ...edit, reason: event.target.value })} /></label>
          <p className="manager-muted">已确认记录修改后退回待核对，不再计入确认汇总；重新核对后可确认。</p>
          <div className="manager-work-actions"><button type="button" className="btn-primary" disabled={busy || !edit.reason.trim()} onClick={() => void save()}>保存明细更正</button><button type="button" className="btn-outline" disabled={busy} onClick={() => setEdit(null)}>收起明细编辑</button></div>
        </div>}
        {item.status === 'draft' && <label className="manager-work-check"><input type="checkbox" checked={reviewed} disabled={busy || reviewRevision !== item.revision} onChange={event => { setReviewed(event.target.checked); setReviewRevision(item.revision); }} />已核对本条工作说明和全部时间区间</label>}
        <label>明细核对或操作说明<textarea className="textarea-box" rows={2} value={actionNote} maxLength={2000} disabled={busy} onChange={event => setActionNote(event.target.value)} /></label>
        <div className="manager-work-actions">
          {item.status === 'draft' && <button type="button" className="btn-green" disabled={busy || !reviewed || !actionNote.trim() || reviewRevision !== item.revision} onClick={() => void actEntry('confirm')}>确认投入明细</button>}
          {item.status !== 'void' ? <button type="button" className="btn-danger" disabled={busy || !actionNote.trim() || reviewRevision !== item.revision} onClick={() => void actEntry('void')}>作废这条明细</button> : <button type="button" className="btn-outline" disabled={busy || !actionNote.trim() || reviewRevision !== item.revision} onClick={() => void actEntry('reopen')}>恢复为待核对</button>}
        </div>
        <details><summary>查看明细修订与操作历史</summary>{item.history.slice().reverse().map((event, index) => <div className="hmr-row" key={index}><b>{time(event.at)} · {EVENTS[event.type] ?? '记录更新'}</b><p>{event.note}</p><p>当时工作说明：{event.entryNote}</p><p className="manager-muted">当时关联：{workTitle(event.workItemId)}{event.workItemId ? ` · ${event.workItemId}` : ''} · {STATUS[event.status]}</p><ul className="manager-time-segments">{event.segments.map((segment, index) => <li key={index}>{time(segment.startAt)} → {time(segment.endAt)}</li>)}</ul></div>)}</details>
      </div>}
    </div>}
    {data && <details><summary>按日期与工作项查看已确认投入</summary><p className="manager-muted">日期按上海时区分日；跨午夜的区间分配到对应日期。原累计填报不加入这些明细汇总。</p>
      <div className="manager-time-breakdown"><div><h4>按日期</h4>{data.summary.byDay.length ? <ul>{data.summary.byDay.map(day => <li key={day.date}>{day.date} · {duration(day.seconds)}</li>)}</ul> : <p className="manager-muted">暂无已确认记录。</p>}</div>
        <div><h4>按工作项</h4>{data.summary.byWorkItem.length ? <ul>{data.summary.byWorkItem.map(work => <li key={work.workItemId ?? 'project'}>{workTitle(work.workItemId)} · {duration(work.seconds)}</li>)}</ul> : <p className="manager-muted">暂无已确认记录。</p>}</div></div>
    </details>}
  </section>;
}
