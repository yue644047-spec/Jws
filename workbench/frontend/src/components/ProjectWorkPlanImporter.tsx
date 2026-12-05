import { useEffect, useRef, useState } from 'react';
import { studioApi } from '../api';
import { MarkdownView } from './MarkdownView';
import type { ProjectWorkPlan, ProjectWorkPlanPreview, ProjectWorkPlanTask } from '../../../shared/project-manager';

export function ProjectWorkPlanImporter({ projectId, runId, taskId, output, onImported, onShowWorkItems }: {
  projectId: string; runId: string; taskId: string; output: string; onImported: () => void; onShowWorkItems: () => void;
}) {
  const storageKey = `jws-work-plan:${projectId}:${runId}:${taskId}`;
  const [saved] = useState(() => {
    try { const value = JSON.parse(localStorage.getItem(storageKey) ?? 'null'); if (typeof value?.draft === 'string' && typeof value?.sourceOutput === 'string') return value as { draft: string; sourceOutput: string }; } catch { /* Start with the stored server artifact if this browser draft is unavailable. */ }
    return { draft: output, sourceOutput: output };
  });
  const [draft, setDraft] = useState(saved.draft); const [draftSource, setDraftSource] = useState(saved.sourceOutput);
  const [preview, setPreview] = useState<ProjectWorkPlanPreview | null>(null);
  const [busy, setBusy] = useState(false); const working = useRef(false); const alive = useRef(true);
  const [error, setError] = useState(''); const [cacheError, setCacheError] = useState(''); const [notice, setNotice] = useState('');
  useEffect(() => {
    try { localStorage.setItem(storageKey, JSON.stringify({ draft, sourceOutput: draftSource })); setCacheError(''); }
    catch { setCacheError('当前浏览器未能保存计划草稿；导入记录仍由后台保存。'); }
  }, [storageKey, draft, draftSource]);
  const inspect = async (text = draft) => {
    if (working.current) return; working.current = true; setBusy(true); setError(''); setNotice('');
    try {
      const result = await studioApi.previewWorkPlan(runId, taskId, text);
      if (alive.current) { setPreview(result); setDraft(JSON.stringify(result.plan, null, 2)); }
    } catch (error) { if (alive.current) { setPreview(previous => previous ? { ...previous, fingerprint: '' } : null); setError(error instanceof Error ? error.message : '计划预览失败'); } }
    finally { working.current = false; if (alive.current) setBusy(false); }
  };
  useEffect(() => { alive.current = true; void inspect(saved.draft); return () => { alive.current = false; }; }, [projectId, runId, taskId]);
  const changeTask = (key: string, patch: Partial<ProjectWorkPlanTask>) => {
    if (!preview || busy || preview.imported) return;
    const plan: ProjectWorkPlan = { ...preview.plan, tasks: preview.plan.tasks.map(task => task.key === key ? { ...task, ...patch } : task) };
    setDraft(JSON.stringify(plan, null, 2)); setPreview({ ...preview, plan, fingerprint: '' }); setError(''); setNotice('');
  };
  const importPlan = async () => {
    if (!preview?.fingerprint || preview.imported || working.current) return;
    working.current = true; setBusy(true); setError('');
    try {
      const result = await studioApi.importWorkPlan(runId, taskId, preview.plan, preview.fingerprint);
      if (alive.current) {
        setPreview({ ...preview, imported: result.batch });
        setNotice(result.created ? `已导入 ${result.items.length} 个工作项，尚未开始研发。` : '该计划已导入，本次复用原记录。');
        onImported();
      }
    } catch (error) { if (alive.current) setError(error instanceof Error ? error.message : '批量导入失败'); }
    finally { working.current = false; if (alive.current) setBusy(false); }
  };
  return <section className="manager-plan-import" aria-label="拆解计划预览与导入">
    <h4>核对拆解计划</h4>
    <p className="manager-muted">整批导入需求、依赖、里程碑分组和验收标准。导入后，各工作项从待研发开始，按依赖逐项执行。</p>
    {error && <p className="crypto-banner error" role="alert">{error}</p>}
    {cacheError && <p className="crypto-banner warn">{cacheError}</p>}
    {draftSource !== output && <p className="crypto-banner warn">原始产物已变化，当前保留上次草稿。请重新核对，或载入最新产物。</p>}
    {notice && <p role="status" className="manager-muted">{notice}</p>}
    {preview && <>
      <p className="manager-plan-summary">{preview.plan.summary}</p>
      <div className="manager-work-summary"><span>{preview.counts.items} 个工作项</span><span>{preview.counts.dependencies} 条依赖</span><span>{preview.counts.milestones} 个里程碑分组</span><span>预计 {preview.counts.estimatedMinutes} 分钟</span></div>
      {!preview.fingerprint && <p role="status" className="crypto-banner warn">计划已调整，请重新校验后再导入；上方汇总以最近一次校验为准。</p>}
      {preview.fingerprint && preview.warnings.map(warning => <p key={warning} className="crypto-banner warn">{warning}</p>)}
      {preview.imported && <p role="status" className="crypto-banner">该拆解产物已导入 {preview.imported.items.length} 个工作项。后续需求调整请在工作项中记录，保留原始导入版本。</p>}
      <div className="manager-plan-tasks">{preview.plan.tasks.map(task => <article key={task.key} className="manager-plan-task">
        <div className="manager-section-heading"><h4>{task.title}</h4><span className="manager-muted">{task.deliveryKind === 'implementation' ? '项目文件实现' : '文档产物'} · {task.key}</span></div>
        <p style={{ whiteSpace: 'pre-wrap' }}>{task.description}</p>
        <p className="manager-muted">{task.dependsOn.length ? '依赖：' + task.dependsOn.map(key => preview.plan.tasks.find(task => task.key === key)?.title ?? key).join('、') : '可作为首项安排'}{task.milestone ? ' · ' + task.milestone : ''}{task.targetDate ? ' · 目标 ' + task.targetDate : ''} · 预计 {task.estimatedMinutes} 分钟</p>
        <ul>{task.criteria.map((criterion, index) => <li key={index}>{criterion}</li>)}</ul>
        {!preview.imported && <details><summary>调整该项</summary><div className="manager-edit-grid">
          <label className="manager-full">工作项名称<input className="input-box" value={task.title} maxLength={160} disabled={busy} onChange={event => changeTask(task.key, { title: event.target.value })} /></label>
          <label className="manager-full">需求说明<textarea className="textarea-box" rows={3} value={task.description} maxLength={8000} disabled={busy} onChange={event => changeTask(task.key, { description: event.target.value })} /></label>
          <label className="manager-full">验收标准（每行一条）<textarea className="textarea-box" rows={3} value={task.criteria.join('\n')} disabled={busy} onChange={event => changeTask(task.key, { criteria: event.target.value.split(/\r?\n/u) })} /></label>
          <label>交付类型<select className="input-box" value={task.deliveryKind} disabled={busy} onChange={event => changeTask(task.key, { deliveryKind: event.target.value as ProjectWorkPlanTask['deliveryKind'] })}><option value="implementation">项目文件实现</option><option value="document">文档产物</option></select></label>
          <label>里程碑分组<input className="input-box" value={task.milestone ?? ''} maxLength={100} disabled={busy} onChange={event => changeTask(task.key, { milestone: event.target.value || null })} /></label>
          <label>目标日期<input className="input-box" type="date" value={task.targetDate ?? ''} disabled={busy} onChange={event => changeTask(task.key, { targetDate: event.target.value || null })} /></label>
          <label>优先级<select className="input-box" value={task.priority} disabled={busy} onChange={event => changeTask(task.key, { priority: event.target.value as ProjectWorkPlanTask['priority'] })}><option value="normal">普通</option><option value="high">高</option><option value="low">低</option></select></label>
          <label>预计投入（分钟）<input className="input-box" type="number" min={0} value={task.estimatedMinutes} disabled={busy} onChange={event => changeTask(task.key, { estimatedMinutes: Number(event.target.value) })} /></label>
          <fieldset className="manager-full"><legend>依赖工作项</legend>{preview.plan.tasks.filter(value => value.key !== task.key).map(value => <label className="manager-work-check" key={value.key}><input type="checkbox" checked={task.dependsOn.includes(value.key)} disabled={busy} onChange={event => changeTask(task.key, { dependsOn: event.target.checked ? [...task.dependsOn, value.key] : task.dependsOn.filter(key => key !== value.key) })} />{value.title}</label>)}</fieldset>
        </div></details>}
      </article>)}</div>
    </>}
    <div className="manager-work-actions">
      <button type="button" className="btn-outline" disabled={busy} onClick={() => void inspect()}>{busy ? '处理中…' : '重新校验预览'}</button>
      {preview?.imported ? <button type="button" className="btn-primary" onClick={onShowWorkItems}>查看已导入工作项</button> : <button type="button" className="btn-primary" disabled={busy || !preview?.fingerprint} onClick={() => void importPlan()}>{preview ? `导入 ${preview.counts.items} 个工作项` : '导入工作项'}</button>}
      <button type="button" className="btn-outline" disabled={busy || Boolean(preview?.imported)} onClick={() => { setDraft(output); setDraftSource(output); setPreview(null); setError(''); }}>载入最新产物</button>
    </div>
    <details><summary>修正计划数据</summary><p className="manager-muted">旧版文字报告或格式错误可在此修正。支持 1–50 项；编号须唯一，依赖引用本计划编号。保存草稿不会导入或执行。</p>
      <textarea className="textarea-box manager-plan-json" aria-label="工作项计划数据" rows={12} value={draft} disabled={busy || Boolean(preview?.imported)} onChange={event => { setDraft(event.target.value); setPreview(null); setError(''); setNotice(''); }} />
      <p className="manager-muted">格式：version 为 1；summary 为范围摘要；tasks 每项包含 key、title、description、criteria、deliveryKind、dependsOn。里程碑、日期、优先级及预计分钟数可选。</p>
    </details>
    <details><summary>查看原始拆解产物</summary><MarkdownView content={output} /></details>
  </section>;
}
