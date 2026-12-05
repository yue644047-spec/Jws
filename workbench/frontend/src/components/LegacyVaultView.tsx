import { useEffect, useState } from 'react';
import { studioApi } from '../api';
import type {
  LegacyNote,
  LegacyOverview,
  LegacySessionDigest,
  LegacyTodo,
  ReferencedHubItem,
} from '../types';

type VaultTab = 'notes' | 'todos' | 'sessions' | 'projects';

function fmtTime(ts: number | null | undefined): string {
  if (!ts) return '—';
  return new Date(ts).toLocaleString('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

export function LegacyVaultView({
  onOpenProjectThread,
  onCiteToThread,
}: {
  onOpenProjectThread: (cwd: string) => void;
  onCiteToThread: (item: ReferencedHubItem) => void;
}) {
  const [overview, setOverview] = useState<LegacyOverview | null>(null);
  const [tab, setTab] = useState<VaultTab>('notes');
  const [q, setQ] = useState('');
  const [projectId, setProjectId] = useState('');
  const [todoFilter, setTodoFilter] = useState<'all' | 'false' | 'true'>('false');

  const [notes, setNotes] = useState<LegacyNote[]>([]);
  const [notesTotal, setNotesTotal] = useState(0);
  const [selectedNote, setSelectedNote] = useState<LegacyNote | null>(null);

  const [todos, setTodos] = useState<LegacyTodo[]>([]);
  const [todosTotal, setTodosTotal] = useState(0);

  const [sessions, setSessions] = useState<LegacySessionDigest[]>([]);
  const [sessionsTotal, setSessionsTotal] = useState(0);
  const [selectedSession, setSelectedSession] = useState<{
    id: string;
    title: string;
    cwd: string;
    date: string;
    content: string;
  } | null>(null);

  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    void studioApi
      .legacyOverview()
      .then(setOverview)
      .catch(err => setErrorMsg(err instanceof Error ? err.message : '读取历史资料库失败'));
  }, []);

  const loadTab = async (nextTab = tab, query = q, proj = projectId, done = todoFilter) => {
    setErrorMsg(null);
    try {
      if (nextTab === 'notes') {
        const res = await studioApi.legacyNotes({ q: query || undefined, projectId: proj || undefined, limit: 80 });
        setNotes(res.notes);
        setNotesTotal(res.total);
        setSelectedNote(prev => (prev && res.notes.some(n => n.id === prev.id) ? prev : res.notes[0] ?? null));
      } else if (nextTab === 'todos') {
        const res = await studioApi.legacyTodos({
          q: query || undefined,
          projectId: proj || undefined,
          done: done === 'all' ? undefined : done,
          limit: 150,
        });
        setTodos(res.todos);
        setTodosTotal(res.total);
      } else if (nextTab === 'sessions') {
        const res = await studioApi.legacySessions({ q: query || undefined, limit: 100 });
        setSessions(res.sessions);
        setSessionsTotal(res.total);
        if (res.sessions[0] && !selectedSession) {
          void openSession(res.sessions[0].id);
        }
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '加载数据失败');
    }
  };

  useEffect(() => {
    void loadTab(tab, q, projectId, todoFilter);
  }, [tab, projectId, todoFilter]);

  const openSession = async (id: string) => {
    try {
      const detail = await studioApi.legacySessionDetail(id);
      setSelectedSession(detail);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '读取会话摘要失败');
    }
  };

  const projectNameById = new Map((overview?.projects ?? []).map(p => [p.id, p.name]));

  return (
    <section className="page-shell">
      <div className="page-header">
        <div>
          <h1>资料库</h1>
          <p>
            历史归档 · {overview?.counts.notes ?? 0} 篇笔记 · {overview?.counts.openTodos ?? 0} 条未完成待办 · {overview?.counts.sessions ?? 0} 条会话
          </p>
        </div>
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          <button type="button" className={`file-pill${tab === 'notes' ? ' active' : ''}`} onClick={() => setTab('notes')}>
            笔记 ({overview?.counts.notes ?? 0})
          </button>
          <button type="button" className={`file-pill${tab === 'todos' ? ' active' : ''}`} onClick={() => setTab('todos')}>
            待办 ({overview?.counts.openTodos ?? 0})
          </button>
          <button type="button" className={`file-pill${tab === 'sessions' ? ' active' : ''}`} onClick={() => setTab('sessions')}>
            历史会话 ({overview?.counts.sessions ?? 0})
          </button>
          <button type="button" className={`file-pill${tab === 'projects' ? ' active' : ''}`} onClick={() => setTab('projects')}>
            项目与智能体 ({overview?.counts.projects ?? 0})
          </button>
        </div>
      </div>

      {errorMsg && <div className="crypto-banner error" style={{ margin: '10px 20px 0' }}>{errorMsg}</div>}

      {tab === 'notes' && (
        <div className="split-pane">
          <div className="split-list">
            <div className="split-search-bar" style={{ flexDirection: 'column', gap: 6 }}>
              <div style={{ display: 'flex', gap: 6 }}>
                <input
                  className="input-box"
                  placeholder="搜索笔记标题、正文或标签…"
                  value={q}
                  onChange={e => setQ(e.target.value)}
                  onKeyDown={e => { if (e.key === 'Enter') void loadTab('notes', q, projectId, todoFilter); }}
                />
                <button type="button" className="btn-outline" onClick={() => void loadTab('notes', q, projectId, todoFilter)}>搜索</button>
              </div>
              <select className="select-mini" value={projectId} onChange={e => setProjectId(e.target.value)}>
                <option value="">全部项目 ({notesTotal})</option>
                {(overview?.projects ?? []).map(p => (
                  <option key={p.id} value={p.id}>{p.name}</option>
                ))}
              </select>
            </div>
            <div className="split-items">
              {notes.map(n => (
                <button
                  key={n.id}
                  type="button"
                  className={`item-card${selectedNote?.id === n.id ? ' active' : ''}`}
                  onClick={() => setSelectedNote(n)}
                >
                  <span className="item-card-title">{n.title || '无标题笔记'}</span>
                  <span className="item-card-meta">
                    {(n.projectId && projectNameById.get(n.projectId)) || n.folder || '全局'} · {fmtTime(n.updatedAt || n.createdAt)}
                  </span>
                </button>
              ))}
            </div>
          </div>

          <div className="split-detail">
            {!selectedNote ? (
              <div style={{ color: 'var(--muted)' }}>从左侧选择一篇笔记阅读</div>
            ) : (
              <>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 12 }}>
                  <div>
                    <h2 style={{ fontSize: 16, fontWeight: 600 }}>{selectedNote.title}</h2>
                    <p style={{ fontSize: 13, color: 'var(--muted)', marginTop: 4 }}>
                      更新于 {fmtTime(selectedNote.updatedAt || selectedNote.createdAt)}
                      {selectedNote.tags?.length ? ` · 标签：${selectedNote.tags.join(' / ')}` : ''}
                    </p>
                  </div>
                  <button
                    type="button"
                    className="btn-outline"
                    onClick={() => onCiteToThread({
                      id: `note-${selectedNote.id}`,
                      title: selectedNote.title,
                      summary: selectedNote.content.slice(0, 2000),
                      app: '历史笔记库',
                      source: 'brain-sqlite',
                    })}
                  >
                    引用到工作台对话
                  </button>
                </div>
                <div className="card-panel">
                  <div style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word', fontSize: 13, lineHeight: 1.65 }}>
                    {selectedNote.content}
                  </div>
                </div>
              </>
            )}
          </div>
        </div>
      )}

      {tab === 'todos' && (
        <div className="crypto-scroll">
          <div className="crypto-toolbar" style={{ marginBottom: 12 }}>
            <div style={{ display: 'flex', gap: 6 }}>
              {(['false', 'all', 'true'] as const).map(st => (
                <button
                  key={st}
                  type="button"
                  className={`file-pill${todoFilter === st ? ' active' : ''}`}
                  onClick={() => setTodoFilter(st)}
                >
                  {st === 'false' ? '未完成' : st === 'true' ? '已完成' : '全部'}
                </button>
              ))}
            </div>
            <div style={{ display: 'flex', gap: 6 }}>
              <input
                className="input-box"
                style={{ width: 240 }}
                placeholder="搜索待办内容…"
                value={q}
                onChange={e => setQ(e.target.value)}
                onKeyDown={e => { if (e.key === 'Enter') void loadTab('todos', q, projectId, todoFilter); }}
              />
              <button type="button" className="btn-outline" onClick={() => void loadTab('todos', q, projectId, todoFilter)}>搜索</button>
            </div>
          </div>
          <div className="card-panel">
            <h3>历史待办 ({todosTotal})</h3>
            {todos.length === 0 ? (
              <div style={{ color: 'var(--muted)' }}>暂无符合条件的待办</div>
            ) : (
              todos.map(t => (
                <div key={t.id} className="hmr-row">
                  <div className="hmr-row-top">
                    <span style={{ textDecoration: t.done ? 'line-through' : 'none', color: t.done ? 'var(--muted)' : 'var(--ink)' }}>
                      {t.done ? '✓ ' : '○ '}{t.text}
                    </span>
                    <span className="badge-soft">
                      {(t.projectId && projectNameById.get(t.projectId)) || t.date || fmtTime(t.createdAt)}
                    </span>
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      )}

      {tab === 'sessions' && (
        <div className="split-pane">
          <div className="split-list">
            <div className="split-search-bar">
              <input
                className="input-box"
                placeholder="搜索历史会话标题或目录…"
                value={q}
                onChange={e => setQ(e.target.value)}
                onKeyDown={e => { if (e.key === 'Enter') void loadTab('sessions', q, projectId, todoFilter); }}
              />
              <button type="button" className="btn-outline" onClick={() => void loadTab('sessions', q, projectId, todoFilter)}>
                搜 ({sessionsTotal})
              </button>
            </div>
            <div className="split-items">
              {sessions.map(s => (
                <button
                  key={s.id}
                  type="button"
                  className={`item-card${selectedSession?.id === s.id ? ' active' : ''}`}
                  onClick={() => void openSession(s.id)}
                >
                  <span className="item-card-title">{s.title}</span>
                  <span className="item-card-meta mono">
                    {s.date} · {s.cwd.split(/[\\/]/).filter(Boolean).pop() || s.cwd}
                  </span>
                </button>
              ))}
            </div>
          </div>

          <div className="split-detail">
            {!selectedSession ? (
              <div style={{ color: 'var(--muted)' }}>从左侧选择一条历史会话摘要</div>
            ) : (
              <>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 12 }}>
                  <div>
                    <h2 style={{ fontSize: 16, fontWeight: 600 }}>{selectedSession.title}</h2>
                    <p className="mono" style={{ fontSize: 13, color: 'var(--muted)', marginTop: 4 }}>
                      {selectedSession.date} · {selectedSession.cwd}
                    </p>
                  </div>
                  <div style={{ display: 'flex', gap: 8 }}>
                    <button
                      type="button"
                      className="btn-outline"
                      onClick={() => onCiteToThread({
                        id: `sess-${selectedSession.id}`,
                        title: `历史会话：${selectedSession.title}`,
                        summary: selectedSession.content.slice(0, 2000),
                        app: '历史会话归档',
                        source: 'session-digest',
                      })}
                    >
                      带入工作台对话
                    </button>
                    {selectedSession.cwd && (
                      <button type="button" className="btn-primary" onClick={() => onOpenProjectThread(selectedSession.cwd)}>
                        在该目录新建线程
                      </button>
                    )}
                  </div>
                </div>
                <div className="card-panel">
                  <div style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word', fontSize: 13, lineHeight: 1.65 }}>
                    {selectedSession.content}
                  </div>
                </div>
              </>
            )}
          </div>
        </div>
      )}

      {tab === 'projects' && (
        <div className="crypto-scroll">
          <div className="settings-grid" style={{ padding: 0 }}>
            <div className="card-panel">
              <h3>旧工作台登记项目 ({overview?.projects.length ?? 0})</h3>
              {(overview?.projects ?? []).map(p => (
                <div key={p.id} className="hmr-row">
                  <div className="hmr-row-top">
                    <b>{p.name}</b>
                    {p.workspacePath && (
                      <button type="button" className="btn-outline" onClick={() => onOpenProjectThread(p.workspacePath!)}>
                        在工作台打开
                      </button>
                    )}
                  </div>
                  {p.workspacePath && <div className="mono" style={{ fontSize: 13, color: 'var(--muted)' }}>{p.workspacePath}</div>}
                </div>
              ))}
            </div>

            <div className="card-panel">
              <h3>自定义智能体 ({overview?.agents.length ?? 0})</h3>
              {(overview?.agents ?? []).map(a => (
                <div key={a.id} className="hmr-row">
                  <div className="hmr-row-top">
                    <b>{a.name}</b>
                    <span className="badge-soft">{a.preset || a.module || 'agent'}</span>
                  </div>
                  {a.prompt && <div style={{ fontSize: 13, color: 'var(--ink-2)' }}>{a.prompt.slice(0, 220)}</div>}
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
