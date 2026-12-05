import { useEffect, useRef, useState } from 'react';
import { studioApi } from '../api';
import { MarkdownView } from './MarkdownView';
import { ProjectWorkItemsPanel } from './ProjectWorkItemsPanel';
import { ProjectMilestonesPanel } from './ProjectMilestonesPanel';
import { ProjectTimePanel } from './ProjectTimePanel';
import { ProjectWorkPlanImporter } from './ProjectWorkPlanImporter';
import type { PipelineThread, ProjectInfo, StudioProject } from '../types';
import { ENGINEERING_PROJECT_KINDS, RESEARCH_PROJECT_KINDS } from '../../../shared/project-manager';
import type { ManagedProjectView, ProjectAgentRole, ProjectAgentRun, ProjectAgentTask, ProjectCatalogEntry, ProjectManagerOverview, ProjectProfile } from '../../../shared/project-manager';

const ROLES: Record<ProjectAgentRole, string> = { collect: '资料收集', analyze: '信息分析', algorithm: '算法撰写', decompose: '项目拆解' };
const RUN_LABELS: Record<ProjectAgentRun['status'], string> = { planning: '总控规划中', running: 'Agent 协作中', completed: '产物已生成', failed: '执行遇到问题', interrupted: '已中断', cancelled: '已停止' };
const TASK_LABELS: Record<ProjectAgentTask['status'], string> = { pending: '待执行', running: '执行中', completed: '产物已生成', failed: '失败' };
const ACTIVE = ['planning', 'running'];
const PROJECT_LABELS: Record<ProjectProfile['status'], string> = { planned: '待安排', active: '进行中', paused: '已暂停', completed: '已完成' };
const ENGINEERING = new Set<string>(ENGINEERING_PROJECT_KINDS);
const RESEARCH = new Set<string>(RESEARCH_PROJECT_KINDS);
type ProjectScope = 'engineering' | 'research' | 'all' | 'reference';
interface ProjectRow { id: string; name: string; goal: string; managed: ManagedProjectView | null; catalog: ProjectCatalogEntry | null; }
function projectRows(data: ProjectManagerOverview | null): ProjectRow[] {
  if (!data) return [];
  const rows: ProjectRow[] = data.projects.map(project => ({ id: project.id, name: project.name, goal: project.profile.goal || project.description || project.catalog?.summary || '', managed: project, catalog: project.catalog }));
  for (const entry of data.catalog?.entries ?? []) if (!data.projects.some(project => project.catalog?.name === entry.name)) rows.push({ id: `catalog:${entry.name}`, name: entry.name, goal: entry.summary, managed: null, catalog: entry });
  return rows;
}
function inScope(row: ProjectRow, scope: ProjectScope): boolean {
  if (scope === 'all') return true;
  if (scope === 'reference') return row.catalog?.enrollable === false;
  return scope === 'research' ? RESEARCH.has(row.catalog?.kind ?? '') : !row.catalog || ENGINEERING.has(row.catalog.kind);
}
function CatalogDetails({ entry, asOfDate, expanded = false }: { entry: ProjectCatalogEntry; asOfDate?: string; expanded?: boolean }) {
  return <details className="manager-catalog-info" open={expanded}>
    <summary>盘点资料 · {entry.kind}</summary>
    <div className="manager-catalog-body"><div className="manager-meta"><span>{entry.category}</span>{asOfDate && <span>盘点日期：{asOfDate}</span>}</div>
      <p><strong>盘点阶段</strong> {entry.stage}</p><p>{entry.stack.join('、') || entry.kind}</p>
      {entry.codeRoot !== entry.path && <p>代码目录：{entry.codeRoot}</p>}{entry.sources.map(source => <p className="manager-catalog-source" key={source}>{source.replaceAll('\\', '/').replace(entry.path.replaceAll('\\', '/') + '/', '')}</p>)}
    </div>
  </details>;
}
function fmtTime(at: number | null) { return at ? new Date(at).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) : '暂无记录'; }
function needsAttention(project: ManagedProjectView, latestRun?: ProjectAgentRun) {
  return Boolean(project.profile.blockers || project.activity.attention > 0 || (latestRun && ['failed', 'interrupted'].includes(latestRun.status)));
}
function activityLabel(project: ManagedProjectView, latestRun?: ProjectAgentRun) {
  if (project.profile.blockers) return '有阻塞待处理';
  if (project.activity.attention) return `${project.activity.attention} 个会话待处理`;
  if (latestRun && ['failed', 'interrupted'].includes(latestRun.status)) return 'Agent 协作待处理';
  if (latestRun && ACTIVE.includes(latestRun.status)) return 'Agent 正在协作';
  if (project.activity.running) return `${project.activity.running} 个会话运行中`;
  if (project.profile.status === 'planned' && !project.activity.latestAt && !latestRun) return `${project.catalog?.kind ?? '项目'} · 待安排`;
  if (latestRun && latestRun.updatedAt >= (project.activity.latestAt ?? 0)) return `最近协作 ${fmtTime(latestRun.updatedAt)}`;
  return `最近会话 ${fmtTime(project.activity.latestAt)}`;
}

export function ProjectManagerView({ workspaceRepos, onAddProject, onOpenThread, onOpenProject, onHandoff, onThreadReady }: {
  workspaceRepos: ProjectInfo[];
  onAddProject: (repo: ProjectInfo) => Promise<StudioProject>;
  onOpenThread: (id: string) => void;
  onOpenProject: (id: string) => Promise<void>;
  onHandoff: (project: ManagedProjectView, run: ProjectAgentRun, task: ProjectAgentTask) => Promise<void>;
  onThreadReady?: (thread: PipelineThread) => void;
}) {
  const [data, setData] = useState<ProjectManagerOverview | null>(null);
  const [projectId, setProjectId] = useState(() => localStorage.getItem('jws-managed-project') ?? '');
  const [filter, setFilter] = useState('');
  const [scope, setScope] = useState<ProjectScope>(() => {
    const saved = localStorage.getItem('jws-project-scope');
    return saved && ['engineering', 'research', 'all', 'reference'].includes(saved) ? saved as ProjectScope : 'engineering';
  });
  const [draft, setDraft] = useState<ProjectProfile | null>(null);
  const [request, setRequest] = useState('');
  const [runId, setRunId] = useState('');
  const [run, setRun] = useState<ProjectAgentRun | null>(null);
  const [taskId, setTaskId] = useState('');
  const [addCwd, setAddCwd] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const alive = useRef(true);
  const projectRef = useRef(projectId);
  const requestDrafts = useRef<Record<string, string>>({});
  const runSectionRef = useRef<HTMLElement>(null);
  const dispatchRef = useRef<HTMLElement>(null);
  const requestInputRef = useRef<HTMLTextAreaElement>(null);
  const workItemsRef = useRef<HTMLDivElement>(null);
  const [workItemsRevision, setWorkItemsRevision] = useState(0);

  const refresh = async () => {
    try {
      const result = await studioApi.projectManager();
      if (!alive.current) return null;
      setData(result);
      setProjectId(previous => {
        const enrolled = result.projects.find(project => project.catalog && `catalog:${project.catalog.name}` === previous);
        if (enrolled) return enrolled.id;
        return projectRows(result).some(row => row.id === previous) ? previous : result.projects[0]?.id ?? projectRows(result)[0]?.id ?? '';
      });
      return result;
    } catch (error) { if (alive.current) setError(error instanceof Error ? error.message : '读取项目管理失败'); return null; }
  };
  useEffect(() => {
    alive.current = true;
    void refresh();
    const timer = window.setInterval(() => { if (!document.hidden) void refresh(); }, 3000);
    return () => { alive.current = false; window.clearInterval(timer); };
  }, []);
  const project = data?.projects.find(project => project.id === projectId) ?? null;
  const rows = projectRows(data);
  const selectedCatalog = project?.catalog ?? rows.find(row => row.id === projectId)?.catalog ?? null;
  const runs = data?.runs.filter(run => run.projectId === projectId) ?? [];
  const latestRun = runs[0];
  const currentRunId = runs.some(run => run.id === runId) ? runId : runs[0]?.id ?? '';
  const currentRunMeta = runs.find(run => run.id === currentRunId);
  const running = runs.some(run => ACTIVE.includes(run.status));
  const currentRun = run?.id === currentRunId && run.projectId === projectId ? run : null;
  const selectedTask = currentRun?.tasks.find(task => task.id === taskId) ?? currentRun?.tasks.find(task => task.status === 'running') ?? currentRun?.tasks.at(-1) ?? null;

  useEffect(() => {
    requestDrafts.current[projectRef.current] = request;
    projectRef.current = projectId;
    setRequest(requestDrafts.current[projectId] ?? '');
    setDraft(null); setRunId(''); setRun(null); setTaskId(''); setError(null); setNotice(null);
    if (projectId) localStorage.setItem('jws-managed-project', projectId);
  }, [projectId]);
  useEffect(() => { localStorage.setItem('jws-project-scope', scope); }, [scope]);
  useEffect(() => {
    if (!currentRunId) return;
    let current = true;
    void studioApi.projectAgentRun(currentRunId).then(result => { if (current) setRun(result); }).catch(error => { if (current) setError(error instanceof Error ? error.message : '读取协作记录失败'); });
    return () => { current = false; };
  }, [currentRunId, currentRunMeta?.updatedAt, projectId]);

  const action = async (fn: () => Promise<void>) => {
    if (busy) return;
    setBusy(true); setError(null); setNotice(null);
    try { await fn(); } catch (error) { if (alive.current) setError(error instanceof Error ? error.message : '操作失败'); }
    finally { if (alive.current) setBusy(false); }
  };
  const updateDraft = (patch: Partial<ProjectProfile>) => { if (project) setDraft({ ...(draft ?? project.profile), ...patch }); };
  const saveProfile = () => action(async () => {
    if (!project || !draft) return;
    const updated = await studioApi.updateManagedProject(project.id, draft);
    if (projectRef.current === project.id) { setDraft(updated); setNotice('项目目标与安排已保存'); }
    await refresh();
  });
  const startRun = () => action(async () => {
    if (!project) return;
    if (project.profile.status === 'planned') await studioApi.updateManagedProject(project.id, { status: 'active' });
    const result = await studioApi.startProjectAgents(project.id, request.trim());
    if (projectRef.current === project.id) { setRunId(result.id); setRun(result); setTaskId(''); }
    await refresh();
    if (projectRef.current === project.id) window.setTimeout(() => runSectionRef.current?.scrollIntoView({ block: 'start' }), 0);
  });
  const actRun = (kind: 'resume' | 'cancel') => action(async () => {
    if (!currentRun) return;
    const result = await studioApi.actProjectAgents(currentRun.id, kind);
    if (projectRef.current === result.projectId) setRun(result);
    await refresh();
  });
  const syncCatalog = (names?: string[]) => action(async () => {
    const result = await studioApi.syncProjectCatalog(names);
    await refresh();
    setNotice(names ? '项目已纳入，目标与下一步已补齐' : `项目盘点已同步：${result.managedProjects} 个管理项目，${result.referenceEntries} 项参考目录`);
  });
  const changeScope = (next: ProjectScope) => {
    setScope(next); setFilter('');
    if (!rows.some(row => row.id === projectId && inScope(row, next))) setProjectId(rows.find(row => inScope(row, next))?.id ?? '');
  };
  const scopeSelect = (mobile = false) => <select className="input-box" aria-label={mobile ? '筛选项目范围（窄屏）' : '筛选项目范围'} value={scope} onChange={event => changeScope(event.target.value as ProjectScope)}><option value="engineering">开发工程 · {rows.filter(row => inScope(row, 'engineering')).length}</option><option value="research">研究与资料 · {rows.filter(row => inScope(row, 'research')).length}</option><option value="all">全部目录 · {rows.length}</option><option value="reference">环境与归档 · {rows.filter(row => inScope(row, 'reference')).length}</option></select>;
  const addOptions = workspaceRepos.filter(repo => !data?.projects.some(project => project.cwd.toLowerCase() === repo.path.toLowerCase()) && !data?.catalog?.entries.some(entry => !entry.enrollable && entry.path.replaceAll('\\', '/').toLowerCase() === repo.path.replaceAll('\\', '/').toLowerCase()));
  const editable = draft ?? project?.profile;
  const visible = rows.filter(row => inScope(row, scope) && `${row.name} ${row.goal} ${row.managed?.cwd ?? row.catalog?.path} ${row.catalog?.category ?? ''} ${row.catalog?.kind ?? ''}`.toLowerCase().includes(filter.toLowerCase()));

  return <section className="page-shell project-manager-page">
    <div className="page-header">
      <div><h1>项目管理</h1><p>总览项目进展，按需求调度专职 Agent</p></div>
      <div className="page-actions">
        <button type="button" className="btn-outline" disabled={busy} onClick={() => void refresh()}>刷新</button>
        {data?.catalog && <button type="button" className="btn-outline" disabled={busy} onClick={() => void syncCatalog()}>{busy ? '处理中…' : '同步项目盘点'}</button>}
        <details className="manager-add-menu"><summary className="btn-primary">纳入项目</summary><div className="manager-add-body">
          <label>选择本地项目<select className="input-box" aria-label="选择要纳入管理的项目" value={addCwd} onChange={event => setAddCwd(event.target.value)}><option value="">请选择项目目录</option>{addOptions.map(repo => <option key={repo.path} value={repo.path}>{repo.name}</option>)}</select></label>
          {!addOptions.length && <p>暂无未纳入的开发目录，可从会话侧栏新建项目。</p>}
          <button type="button" className="btn-primary" disabled={busy || !addCwd} onClick={() => void action(async () => { const repo = addOptions.find(repo => repo.path === addCwd); if (!repo) return; const created = await onAddProject(repo); await refresh(); setProjectId(created.id); setAddCwd(''); })}>纳入管理</button>
        </div></details>
      </div>
    </div>
    {error && <div className="manager-message error" role="alert">{error}<button type="button" onClick={() => setError(null)} aria-label="关闭错误提示">×</button></div>}
    {notice && <div className="manager-message" role="status">{notice}<button type="button" onClick={() => setNotice(null)} aria-label="关闭通知">×</button></div>}
    {!data ? <div className="empty-hero"><h3>{error ? '项目管理暂不可用' : '正在读取项目…'}</h3>{error && <button className="btn-outline" onClick={() => void refresh()}>重新读取</button>}</div> : <>
      <div className="manager-overview" aria-label="项目总览">
        <span><b>{data.projects.length}</b> 个管理项目</span><span><b>{data.projects.filter(project => project.profile.status === 'planned').length}</b> 待安排</span><span><b>{data.projects.filter(project => project.profile.status === 'active').length}</b> 进行中</span><span><b>{data.projects.filter(project => needsAttention(project, data.runs.find(run => run.projectId === project.id))).length}</b> 需关注</span><span><b>{data.runs.filter(run => ACTIVE.includes(run.status)).length}</b> 正在协作</span>
      </div>
      <div className="manager-layout">
        <div className="manager-mobile-project"><label>范围{scopeSelect(true)}</label><label>当前条目<select className="input-box" aria-label="切换管理项目" value={projectId} onChange={event => setProjectId(event.target.value)}>{visible.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label></div>
        <aside className="manager-projects" aria-label="管理中的项目">{scopeSelect()}<input className="input-box" aria-label="搜索管理中的项目" placeholder="搜索项目…" value={filter} onChange={event => setFilter(event.target.value)} />
          {!visible.length && <p className="manager-muted">{rows.length ? '没有匹配的项目' : '从右上角纳入一个项目，开始管理。'}</p>}
          {visible.map(item => <button type="button" key={item.id} title={item.name} className={`manager-project-row${item.id === projectId ? ' selected' : ''}`} aria-current={item.id === projectId ? 'true' : undefined} onClick={() => setProjectId(item.id)}>
            <span className="manager-project-name">{item.name}<span className={`manager-project-state ${item.managed?.profile.status ?? ''}`}>{item.managed ? PROJECT_LABELS[item.managed.profile.status] : item.catalog?.enrollable ? '待纳入' : '参考目录'}</span></span>
            <span>{item.goal || '尚未记录项目目标'}</span>
            <small>{item.managed ? activityLabel(item.managed, data.runs.find(run => run.projectId === item.id)) : item.catalog?.category}</small>
          </button>)}
          {data.catalog && <p className="manager-catalog-count">盘点 {data.catalog.entries.length} 项 · 参考 {data.catalog.entries.filter(entry => !entry.enrollable).length} 项</p>}
        </aside>
        <div className="manager-detail">
          {!project || !editable ? selectedCatalog ? <>
            <div className="manager-project-header"><div><h2>{selectedCatalog.name}</h2><p className="manager-path" title={selectedCatalog.path}>{selectedCatalog.path}</p></div><span className="manager-reference-label">{selectedCatalog.enrollable ? '待纳入管理' : '参考目录'}</span></div>
            <div className="manager-project-summary"><p>{selectedCatalog.summary}</p><CatalogDetails entry={selectedCatalog} asOfDate={data.catalog?.asOfDate} expanded /></div>
            <section className="manager-catalog-next"><h3>下一步</h3><p>{selectedCatalog.nextStep}</p>{selectedCatalog.enrollable ? <button className="btn-primary" disabled={busy || !selectedCatalog.available} onClick={() => void syncCatalog([selectedCatalog.name])}>纳入本项目</button> : <p className="manager-muted">作为项目依赖、历史版本或素材查看。</p>}{!selectedCatalog.available && <p className="manager-output-error">目录当前不可用，请检查本地路径。</p>}</section>
          </> : <div className="empty-hero"><h3>选择一个项目</h3><p>查看目标、进展和 Agent 协作记录。</p></div> : <>
            <div className="manager-project-header"><div><h2>{project.name}</h2><p className="manager-path" title={project.cwd}>{project.cwd}</p></div><div className="page-actions"><button type="button" className="btn-primary manager-dispatch-jump" onClick={() => { dispatchRef.current?.scrollIntoView({ block: 'start' }); requestInputRef.current?.focus({ preventScroll: true }); }}>交给项目经理</button><button type="button" className="btn-outline" disabled={busy} onClick={() => void action(() => onOpenProject(project.id))}>打开项目会话</button></div></div>
            <div className="manager-project-summary"><p>{project.profile.goal || '尚未记录项目目标'}</p><div className="manager-meta"><span>优先级：{({ high: '高', normal: '普通', low: '低' })[project.profile.priority]}</span>{project.profile.targetDate && <span>目标日期：{project.profile.targetDate}</span>}<span>纳入工作台：{fmtTime(project.enrolledAt)}</span></div>
              {project.catalog && <CatalogDetails entry={project.catalog} asOfDate={data.catalog?.asOfDate} />}
              {latestRun && <button type="button" className="manager-latest-run" onClick={() => { setRunId(latestRun.id); setTaskId(''); runSectionRef.current?.scrollIntoView({ block: 'start' }); }}><span>最近协作 <strong><span className={`dot ${ACTIVE.includes(latestRun.status) ? 'busy' : latestRun.status === 'failed' ? 'err' : latestRun.status === 'completed' ? 'ok' : ''}`} />{RUN_LABELS[latestRun.status]}</strong></span><span>{latestRun.tasks.length > 0 && `${latestRun.tasks.filter(task => task.status === 'completed').length} / ${latestRun.tasks.length} 项任务 · `}<span className="manager-run-link">查看协作 →</span></span></button>}
              <div className="manager-next"><div><strong>阻塞</strong><p>{project.profile.blockers || (project.activity.attention ? `${project.activity.attention} 个会话需要处理，请查看会话记录。` : '暂无已记录的阻塞')}</p></div><div><strong>下一步</strong><p>{project.profile.nextStep || '尚未记录，可编辑安排或交给项目经理拆解。'}</p></div></div>
              {project.activity.latestThreadId && <button type="button" className="link-btn" onClick={() => onOpenThread(project.activity.latestThreadId!)}>最近会话：{project.activity.latestTitle}</button>}
              <details className="manager-edit"><summary>编辑项目目标与安排</summary><div className="manager-edit-grid">
                <label className="manager-full">项目目标<textarea className="textarea-box" rows={2} value={editable.goal} onChange={event => updateDraft({ goal: event.target.value })} /></label>
                <label>项目状态<select className="input-box" value={editable.status} onChange={event => updateDraft({ status: event.target.value as ProjectProfile['status'] })}><option value="planned">待安排</option><option value="active">进行中</option><option value="paused">暂停</option><option value="completed">已完成</option></select></label>
                <label>优先级<select className="input-box" value={editable.priority} onChange={event => updateDraft({ priority: event.target.value as ProjectProfile['priority'] })}><option value="high">高</option><option value="normal">普通</option><option value="low">低</option></select></label>
                <label>目标日期<input className="input-box" type="date" value={editable.targetDate ?? ''} onChange={event => updateDraft({ targetDate: event.target.value || null })} /></label>
                <label className="manager-full">阻塞说明<input className="input-box" value={editable.blockers} onChange={event => updateDraft({ blockers: event.target.value })} /></label>
                <label className="manager-full">下一步<input className="input-box" value={editable.nextStep} onChange={event => updateDraft({ nextStep: event.target.value })} /></label>
                <div className="manager-full"><button type="button" className="btn-primary" disabled={busy || !draft} onClick={() => void saveProfile()}>{busy ? '处理中…' : '保存安排'}</button></div>
              </div></details>
            </div>
            <div ref={workItemsRef}><ProjectWorkItemsPanel key={project.id} projectId={project.id} projectStatus={project.profile.status} onOpenThread={onOpenThread} onThreadReady={onThreadReady} refreshKey={workItemsRevision} onChange={() => { void refresh(); }} /></div>
            <ProjectMilestonesPanel key={`milestones:${project.id}`} projectId={project.id} refreshKey={workItemsRevision} onChange={() => { void refresh(); }} />
            <ProjectTimePanel key={`time:${project.id}`} projectId={project.id} refreshKey={workItemsRevision} onChange={() => { void refresh(); }} />
            <section className="manager-dispatch" ref={dispatchRef}><h3>交给项目经理</h3><p className="manager-muted">按本次需求选择资料收集、信息分析、算法撰写与项目拆解 Agent，并按依赖推进。</p><textarea className="textarea-box" aria-label="项目管理需求" ref={requestInputRef} rows={3} placeholder="例如：先梳理项目资料和约束，分析方案，再撰写核心算法并拆成可验收的开发任务…" value={request} onChange={event => setRequest(event.target.value)} /><div className="manager-dispatch-footer"><span>资料来自本项目盘点、文档与历史会话</span><button type="button" className="btn-primary" disabled={busy || running || !request.trim() || !['active', 'planned'].includes(project.profile.status)} onClick={() => void startRun()}>{busy ? '正在提交…' : running ? '本项目正在协作' : '规划并开始协作'}</button></div>{project.profile.status === 'planned' ? <p className="manager-muted">首次发起协作时，本项目会转为进行中。</p> : project.profile.status !== 'active' && <p className="manager-muted">将项目状态改为进行中后，可发起协作。</p>}</section>
            <section className="manager-runs" ref={runSectionRef}><div className="manager-section-heading"><h3>本项目协作记录</h3>{runs.length > 0 && <select className="select-mini" aria-label="选择项目协作记录" value={currentRunId} onChange={event => { setRunId(event.target.value); setTaskId(''); }}>{runs.map(run => <option key={run.id} value={run.id}>{fmtTime(run.createdAt)} · {RUN_LABELS[run.status]}</option>)}</select>}</div>
              {!currentRun ? <p className="manager-muted">{runs.length ? '正在读取协作记录…' : '暂无协作记录。项目经理将在收到需求后安排任务。'}</p> : <>
                <div className="manager-run-status"><strong><span className={`dot ${ACTIVE.includes(currentRun.status) ? 'busy' : currentRun.status === 'failed' ? 'err' : currentRun.status === 'completed' ? 'ok' : ''}`} />{RUN_LABELS[currentRun.status]}</strong><span>{currentRun.summary || (currentRun.status === 'planning' ? '项目经理正在梳理需求与任务依赖…' : '尚未生成任务计划')}</span>{ACTIVE.includes(currentRun.status) ? <button className="btn-outline" disabled={busy} onClick={() => void actRun('cancel')}>停止调度</button> : ['failed', 'interrupted', 'cancelled'].includes(currentRun.status) && <button className="btn-primary" disabled={busy || running || project.profile.status !== 'active'} onClick={() => void actRun('resume')}>继续未完成步骤</button>}</div>
                <details className="manager-task-input"><summary>本次协作需求</summary><p>{currentRun.request}</p></details>
                {currentRun.error && <div className="crypto-banner warn" role="status">{currentRun.error}</div>}
                <div className="manager-task-list" aria-label="Agent 任务计划">{currentRun.tasks.map(task => <button type="button" key={task.id} className={`manager-task${selectedTask?.id === task.id ? ' selected' : ''}`} onClick={() => setTaskId(task.id)}><span className={`dot ${task.status === 'running' ? 'busy' : task.status === 'completed' ? 'ok' : task.status === 'failed' ? 'err' : ''}`} /><span><b>{task.title}</b><small>{ROLES[task.role]} · {TASK_LABELS[task.status]}{task.dependsOn.length ? ` · 依赖 ${task.dependsOn.map(id => currentRun.tasks.find(upstream => upstream.id === id)?.title ?? '上游任务').join('、')}` : ''}</small></span></button>)}</div>
                {selectedTask && <div className="manager-output">
                  <div className="manager-section-heading"><div><h3>{selectedTask.title}</h3><p className="manager-muted">{ROLES[selectedTask.role]} · {TASK_LABELS[selectedTask.status]}</p></div>{selectedTask.output && <button type="button" className="btn-outline" disabled={busy} onClick={() => void action(() => onHandoff(project, currentRun, selectedTask))}>{selectedTask.role === 'decompose' ? '作为单项转入研发' : '转入研发会话'}</button>}</div>
                  <details className="manager-task-input"><summary>任务要求与验收标准</summary><p>{selectedTask.instruction}</p><p><b>验收：</b>{selectedTask.acceptance}</p></details>
                  {selectedTask.error && <p className="manager-output-error">{selectedTask.error}</p>}
                  {selectedTask.output ? selectedTask.role === 'decompose' && selectedTask.status === 'completed'
                    ? <ProjectWorkPlanImporter key={`${project.id}:${currentRun.id}:${selectedTask.id}`} projectId={project.id} runId={currentRun.id} taskId={selectedTask.id} output={selectedTask.output}
                        onImported={() => { setWorkItemsRevision(value => value + 1); void refresh(); }} onShowWorkItems={() => workItemsRef.current?.scrollIntoView({ block: 'start' })} />
                    : <MarkdownView content={selectedTask.output} />
                    : <p className="manager-muted">{selectedTask.status === 'running' ? 'Agent 正在生成产物…' : selectedTask.status === 'failed' ? '本步未完成，可继续未完成步骤重试。' : ['cancelled', 'interrupted'].includes(currentRun.status) ? '调度已停止，本任务尚未完成。' : '等待上游任务完成后执行。'}</p>}
                </div>}
                {currentRun.sources.length > 0 && <details className="manager-sources"><summary>来源资料 · {currentRun.sources.length} 份</summary>{currentRun.sources.map(source => <div key={source.id}><b>[{source.id}] {source.path}</b><pre>{source.excerpt}</pre></div>)}</details>}
              </>}
            </section>
          </>}
        </div>
      </div>
    </>}
  </section>;
}
