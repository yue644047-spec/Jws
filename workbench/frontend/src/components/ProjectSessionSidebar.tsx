import { useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import type { PipelineThread, ProjectInfo, StudioProject } from '../types';

/** 边栏宽度：默认 268px，可在 220–380px 之间拖动，结果记在本机。 */
const SIDEBAR_WIDTH_KEY = 'jws-sidebar-width';
const SIDEBAR_MIN_WIDTH = 220;
const SIDEBAR_MAX_WIDTH = 380;
const SIDEBAR_DEFAULT_WIDTH = 268;

function clampSidebarWidth(value: number): number {
  const viewportLimit = Math.max(SIDEBAR_MIN_WIDTH, window.innerWidth - 760);
  const upper = Math.min(SIDEBAR_MAX_WIDTH, viewportLimit);
  return Math.round(Math.min(upper, Math.max(SIDEBAR_MIN_WIDTH, value)));
}

function readStoredSidebarWidth(): number {
  if (typeof window === 'undefined') return SIDEBAR_DEFAULT_WIDTH;
  const saved = Number(localStorage.getItem(SIDEBAR_WIDTH_KEY));
  return Number.isFinite(saved) && saved > 0 ? clampSidebarWidth(saved) : SIDEBAR_DEFAULT_WIDTH;
}

interface Props {
  studioProjects: StudioProject[];
  workspaceRepos: ProjectInfo[];
  threads: PipelineThread[];
  activeProjectId: string | null;
  activeThreadId: string | null;
  jwsRoot: string;
  onSelectThread: (thread: PipelineThread) => void;
  onCreateProject: (input: {
    name: string;
    cwd?: string;
    folderName?: string;
    createEmptyDir?: boolean;
    description?: string;
    previewUrl?: string | null;
    initialPrompt?: string;
    initialMode?: 'chat' | 'autopilot';
  }) => Promise<void>;
  onTogglePinProject: (project: StudioProject) => Promise<void>;
  onDeleteProject: (project: StudioProject) => Promise<void>;
  onCreateSession: (opts: { projectId?: string; parentId?: string | null; cwd?: string; mode?: 'chat' | 'autopilot' | 'pipeline' }) => Promise<void>;
  onTogglePinThread: (thread: PipelineThread) => Promise<void>;
  onDeleteThread: (thread: PipelineThread) => Promise<void>;
}

function sessionDotClass(thread: PipelineThread): string {
  if (thread.status === 'running') return 'dot busy';
  if (thread.status === 'needs_rework' || thread.status === 'failed') return 'dot err';
  if (thread.status === 'completed') return 'dot ok';
  return 'dot';
}

export function ProjectSessionSidebar({
  studioProjects,
  workspaceRepos,
  threads,
  activeProjectId,
  activeThreadId,
  jwsRoot,
  onSelectThread,
  onCreateProject,
  onTogglePinProject,
  onDeleteProject,
  onCreateSession,
  onTogglePinThread,
  onDeleteThread,
}: Props) {
  const [sidebarWidth, setSidebarWidth] = useState(readStoredSidebarWidth);
  const [resizing, setResizing] = useState(false);
  const [narrowViewport, setNarrowViewport] = useState(() => window.innerWidth <= 900);
  const dragOrigin = useRef<{ x: number; width: number } | null>(null);

  useEffect(() => {
    const handleViewportResize = () => {
      setNarrowViewport(window.innerWidth <= 900);
      setSidebarWidth(current => clampSidebarWidth(current));
    };
    window.addEventListener('resize', handleViewportResize);
    return () => window.removeEventListener('resize', handleViewportResize);
  }, []);

  useEffect(() => {
    document.body.classList.toggle('sidebar-resizing', resizing);
    return () => { document.body.classList.remove('sidebar-resizing'); };
  }, [resizing]);

  const commitSidebarWidth = (next: number) => {
    const clamped = clampSidebarWidth(next);
    setSidebarWidth(clamped);
    try { localStorage.setItem(SIDEBAR_WIDTH_KEY, String(clamped)); } catch { /* 隐私模式下忽略 */ }
  };

  const beginResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    dragOrigin.current = { x: event.clientX, width: sidebarWidth };
    setResizing(true);
  };

  const moveResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    const origin = dragOrigin.current;
    if (!origin) return;
    setSidebarWidth(clampSidebarWidth(origin.width + (event.clientX - origin.x)));
  };

  const endResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!dragOrigin.current) return;
    dragOrigin.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    setResizing(false);
    setSidebarWidth(current => {
      const clamped = clampSidebarWidth(current);
      try { localStorage.setItem(SIDEBAR_WIDTH_KEY, String(clamped)); } catch { /* 隐私模式下忽略 */ }
      return clamped;
    });
  };

  const [filterText, setFilterText] = useState('');
  const [collapsedProjects, setCollapsedProjects] = useState<Record<string, boolean>>({});
  const [collapsedNodes, setCollapsedNodes] = useState<Record<string, boolean>>({});
  const [reposExpanded, setReposExpanded] = useState(false);

  const [newProjectOpen, setNewProjectOpen] = useState(false);
  const [projSourceMode, setProjSourceMode] = useState<'empty' | 'existing'>('empty');
  const [projFolderName, setProjFolderName] = useState('');
  const [projName, setProjName] = useState('');
  const [projCwd, setProjCwd] = useState(jwsRoot);
  const [projDesc, setProjDesc] = useState('');
  const [projPreviewUrl, setProjPreviewUrl] = useState('');
  const [projInitialPrompt, setProjInitialPrompt] = useState('');
  const [creating, setCreating] = useState(false);
  const [sidebarError, setSidebarError] = useState<string | null>(null);

  const query = filterText.trim().toLowerCase();

  const repoByCwd = useMemo(() => {
    const map = new Map<string, ProjectInfo>();
    for (const r of workspaceRepos) map.set(r.path.toLowerCase(), r);
    return map;
  }, [workspaceRepos]);

  const unlinkedRepos = useMemo(() => {
    const activeCwds = new Set(studioProjects.map(p => p.cwd.toLowerCase()));
    return workspaceRepos.filter(r => {
      if (activeCwds.has(r.path.toLowerCase())) return false;
      if (!query) return true;
      return r.name.toLowerCase().includes(query) || r.path.toLowerCase().includes(query);
    });
  }, [studioProjects, workspaceRepos, query]);

  const threadsByProject = useMemo(() => {
    const map = new Map<string, PipelineThread[]>();
    for (const t of threads) {
      const pid = t.projectId ?? t.cwd;
      const list = map.get(pid);
      if (list) list.push(t);
      else map.set(pid, [t]);
    }
    return map;
  }, [threads]);

  const activeProject =
    studioProjects.find(p => p.id === activeProjectId) ?? studioProjects[0] ?? null;

  const visibleProjects = useMemo(() => {
    if (!query) return studioProjects;
    return studioProjects.filter(p => {
      if (p.name.toLowerCase().includes(query) || p.cwd.toLowerCase().includes(query)) return true;
      const owned = threadsByProject.get(p.id) ?? [];
      return owned.some(t => t.title.toLowerCase().includes(query));
    });
  }, [studioProjects, threadsByProject, query]);

  const renderSessionTree = (
    projectThreads: PipelineThread[],
    parentId: string | null,
    depth: number,
  ): ReactNode => {
    const validIds = new Set(projectThreads.map(t => t.id));
    const siblings = projectThreads.filter(t => {
      const normalizedParent = t.parentId && validIds.has(t.parentId) && t.parentId !== t.id ? t.parentId : null;
      return normalizedParent === parentId;
    });
    if (depth > 0 && siblings.length > 1) {
      siblings.sort((a, b) => a.createdAt - b.createdAt);
    }
    if (siblings.length === 0) return null;

    return siblings.map(t => {
      if (query) {
        const matchesSelf = t.title.toLowerCase().includes(query);
        const matchesChild = projectThreads.some(c => c.parentId === t.id && c.title.toLowerCase().includes(query));
        const projMatches = (studioProjects.find(p => p.id === t.projectId)?.name ?? '').toLowerCase().includes(query);
        if (!matchesSelf && !matchesChild && !projMatches) return null;
      }
      const children = projectThreads.filter(c => c.parentId === t.id);
      const hasChildren = children.length > 0;
      const isNodeCollapsed = Boolean(collapsedNodes[t.id]) && !query;
      const modeTag = t.mode === 'autopilot' ? '演播' : t.mode === 'chat' ? '会话' : t.mode === 'major' ? '双审' : '流水';

      return (
        <div key={t.id} className="tree-branch-group">
          <div
            className={`thread-row${activeThreadId === t.id ? ' active' : ''}`}
            style={{ paddingLeft: 8 + depth * 14 }}
            onClick={() => onSelectThread(t)}
            role="button"
            tabIndex={0}
            onKeyDown={e => { if (e.key === 'Enter') onSelectThread(t); }}
          >
            {depth > 0 && <span className="tree-elbow" aria-hidden="true">└</span>}
            {hasChildren ? (
              <button
                type="button"
                className="tree-toggle"
                onClick={e => {
                  e.stopPropagation();
                  setCollapsedNodes(prev => ({ ...prev, [t.id]: !prev[t.id] }));
                }}
                title={isNodeCollapsed ? '展开子会话' : '收起子会话'}
              >
                {isNodeCollapsed ? '▸' : '▾'}
              </button>
            ) : (
              <span className={sessionDotClass(t)} />
            )}
            <span className="thread-row-title" title={`${t.title} (${modeTag})`}>
              {t.title}
            </span>
            <span className={`mode-mini-tag ${t.mode}`}>{modeTag}</span>
            <div className="thread-row-actions" onClick={e => e.stopPropagation()}>
              <button
                type="button"
                className="icon-xs"
                title="在此会话下新建子会话"
                onClick={() => {
                  setCollapsedNodes(prev => ({ ...prev, [t.id]: false }));
                  void onCreateSession({ projectId: t.projectId, parentId: t.id, cwd: t.cwd, mode: 'chat' });
                }}
              >
                +
              </button>
              <button
                type="button"
                className="icon-xs"
                title={t.pinned ? '取消置顶' : '置顶'}
                onClick={() => void onTogglePinThread(t)}
              >
                {t.pinned ? '★' : '☆'}
              </button>
              {t.status !== 'running' && (
                <button
                  type="button"
                  className="icon-xs"
                  title="删除会话"
                  onClick={() => void onDeleteThread(t)}
                >
                  ×
                </button>
              )}
            </div>
          </div>
          {hasChildren && !isNodeCollapsed && renderSessionTree(projectThreads, t.id, depth + 1)}
        </div>
      );
    });
  };

  const handleOpenNewProject = () => {
    setProjSourceMode('empty');
    setProjFolderName(`live-demo-${new Date().toISOString().slice(11, 16).replace(':', '')}`);
    setProjName('');
    setProjCwd(activeProject?.cwd ?? jwsRoot);
    setProjDesc('');
    setProjPreviewUrl('');
    setProjInitialPrompt('');
    setSidebarError(null);
    setNewProjectOpen(true);
  };

  const handleSubmitNewProject = async () => {
    setCreating(true);
    setSidebarError(null);
    try {
      const promptTrimmed = projInitialPrompt.trim();
      if (projSourceMode === 'empty') {
        const folder = projFolderName.trim() || 'live-demo';
        await onCreateProject({
          name: projName.trim() || folder,
          folderName: folder,
          createEmptyDir: true,
          description: projDesc.trim(),
          previewUrl: projPreviewUrl.trim() || null,
          ...(promptTrimmed ? { initialPrompt: promptTrimmed, initialMode: 'autopilot' as const } : {}),
        });
      } else {
        await onCreateProject({
          name: projName.trim() || projCwd.split(/[\\/]/u).pop() || '新建大任务',
          cwd: projCwd.trim() || jwsRoot,
          description: projDesc.trim(),
          previewUrl: projPreviewUrl.trim() || null,
          ...(promptTrimmed ? { initialPrompt: promptTrimmed, initialMode: 'autopilot' as const } : {}),
        });
      }
      setNewProjectOpen(false);
    } catch (err) {
      setSidebarError(err instanceof Error ? err.message : '创建任务失败');
    } finally {
      setCreating(false);
    }
  };

  const handlePickDirectory = async () => {
    const bridge = (window as { workbenchDesktop?: { pickDirectory?: () => Promise<string | null> } }).workbenchDesktop;
    if (!bridge?.pickDirectory) return;
    try {
      const picked = await bridge.pickDirectory();
      if (picked) {
        setProjCwd(picked);
        if (!projName.trim()) {
          setProjName(picked.split(/[\\/]/u).pop() ?? '');
        }
      }
    } catch { /* user cancelled or unavailable */ }
  };

  return (
    <aside
      className={`thread-sidebar${resizing ? ' resizing' : ''}`}
      aria-label="项目与会话"
      id="project-session-sidebar"
      style={narrowViewport ? undefined : { width: sidebarWidth }}
    >
      <div className="sidebar-top">
        <div className="sidebar-actions-row">
          <button
            type="button"
            className="new-thread-btn"
            style={{ flex: 1 }}
            onClick={() => {
              void onCreateSession({
                projectId: activeProject?.id,
                cwd: activeProject?.cwd ?? jwsRoot,
                mode: 'chat',
              });
            }}
            title="在当前项目下新建会话"
          >
            <span>+ 新建会话</span>
            <span className="badge-soft" style={{ fontSize: 10.5, maxWidth: 82, overflow: 'hidden', textOverflow: 'ellipsis' }}>
              {activeProject?.name ?? 'Jws'}
            </span>
          </button>
          <button
            type="button"
            className="btn-primary"
            style={{ height: 32, padding: '0 10px' }}
            onClick={handleOpenNewProject}
            title="新建项目或派发自动拆解任务"
          >
            + 项目
          </button>
        </div>

        <input
          className="sidebar-search"
          placeholder="搜索项目或会话…"
          aria-label="搜索项目或会话"
          value={filterText}
          onChange={e => setFilterText(e.target.value)}
        />
      </div>

      {sidebarError && <div className="crypto-banner error" style={{ margin: '8px 10px 0' }}>{sidebarError}</div>}

      <div className="sidebar-list">
        <div className="tree-section-label">项目 <span>{visibleProjects.length}</span></div>

        {visibleProjects.map(project => {
          const ownedThreads = threadsByProject.get(project.id) ?? [];
          const repoMeta = repoByCwd.get(project.cwd.toLowerCase());
          const collapsed = Boolean(collapsedProjects[project.id]) && !query;
          const isCurrentProject = project.id === activeProject?.id;

          return (
            <div key={project.id} className={`project-tree-node${isCurrentProject ? ' current' : ''}`}>
              <div
                className="proj-group-hdr tree-project-hdr"
                onClick={() => setCollapsedProjects(prev => ({ ...prev, [project.id]: !prev[project.id] }))}
                role="button"
                tabIndex={0}
                onKeyDown={e => {
                  if (e.key === 'Enter') setCollapsedProjects(prev => ({ ...prev, [project.id]: !prev[project.id] }));
                }}
              >
                <span className="proj-hdr-left" title={`${project.name}\n${project.cwd}`}>
                  <span className="tree-caret">{collapsed ? '▸' : '▾'}</span>
                  <span className="proj-hdr-name">{project.name}</span>
                  {repoMeta?.branch && <span className="proj-branch-tag">({repoMeta.branch})</span>}
                  <span className="proj-count-tag">{ownedThreads.length}</span>
                </span>
                <div className="proj-hdr-actions" onClick={e => e.stopPropagation()}>
                  <button
                    type="button"
                    className="proj-add-mini"
                    title={`在「${project.name}」下新建会话`}
                    onClick={() => {
                      setCollapsedProjects(prev => ({ ...prev, [project.id]: false }));
                      void onCreateSession({ projectId: project.id, cwd: project.cwd, mode: 'chat' });
                    }}
                  >
                    +
                  </button>
                  <button
                    type="button"
                    className="icon-xs"
                    title={project.pinned ? '取消置顶任务' : '置顶任务'}
                    onClick={() => void onTogglePinProject(project)}
                  >
                    {project.pinned ? '★' : '☆'}
                  </button>
                  {studioProjects.length > 1 && (
                    <button
                      type="button"
                      className="icon-xs"
                      title="移除任务节点（不会删除磁盘文件）"
                      onClick={() => {
                        void onDeleteProject(project).catch(err => {
                          setSidebarError(err instanceof Error ? err.message : '删除失败');
                        });
                      }}
                    >
                      ×
                    </button>
                  )}
                </div>
              </div>

              {!collapsed && (
                <div className="proj-tree-children">
                  {ownedThreads.length === 0 ? (
                    <button
                      type="button"
                      className="tree-empty-add"
                      onClick={() => void onCreateSession({ projectId: project.id, cwd: project.cwd, mode: 'chat' })}
                    >
                      + 开启第一个会话
                    </button>
                  ) : (
                    renderSessionTree(ownedThreads, null, 0)
                  )}
                </div>
              )}
            </div>
          );
        })}

        {unlinkedRepos.length > 0 && (
          <div className="repo-catalog-box">
            <button
              type="button"
              className="tree-section-toggle"
              onClick={() => setReposExpanded(v => !v)}
            >
              <span>{reposExpanded || query ? '▾' : '▸'} 其余本地项目目录 ({unlinkedRepos.length})</span>
              <span style={{ fontSize: 11, color: 'var(--muted)' }}>点击加入大任务树</span>
            </button>
            {(reposExpanded || Boolean(query)) && (
              <div className="repo-catalog-list">
                {unlinkedRepos.map(repo => (
                  <div key={repo.path} className="proj-group-hdr repo-item-row">
                    <span className="proj-hdr-name" title={repo.path}>
                      {repo.name}{repo.branch ? ` (${repo.branch})` : ''}
                    </span>
                    <button
                      type="button"
                      className="proj-add-mini"
                      title={`将 ${repo.name} 加入任务树并开启会话`}
                      onClick={() => {
                        void onCreateProject({
                          name: repo.name,
                          cwd: repo.path,
                        });
                      }}
                    >
                      +
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      {newProjectOpen && (
        <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="派发大任务 Project">
          <div className="modal-card" style={{ width: 'min(520px, 95vw)' }}>
            <div className="modal-head">
              <h3>派发新大任务（Project）</h3>
              <button type="button" className="icon-xs" onClick={() => setNewProjectOpen(false)}>×</button>
            </div>
            <div className="modal-body">
              <div style={{ display: 'flex', gap: 6 }}>
                <button
                  type="button"
                  className={`file-pill${projSourceMode === 'empty' ? ' active' : ''}`}
                  onClick={() => setProjSourceMode('empty')}
                >
                  从零建空白目录（推荐直播从无到有）
                </button>
                <button
                  type="button"
                  className={`file-pill${projSourceMode === 'existing' ? ' active' : ''}`}
                  onClick={() => setProjSourceMode('existing')}
                >
                  关联已有本地目录
                </button>
              </div>

              <label style={{ display: 'flex', flexDirection: 'column', gap: 5, fontSize: 12.5 }}>
                <span>大任务 / Project 显示名称</span>
                <input
                  className="input-box"
                  placeholder="例如：极简计算器直播开发、股票看板原型、Vestra 改造"
                  value={projName}
                  onChange={e => setProjName(e.target.value)}
                />
              </label>

              {projSourceMode === 'empty' ? (
                <label style={{ display: 'flex', flexDirection: 'column', gap: 5, fontSize: 12.5 }}>
                  <span>新建空白目录名（自动建立全新 0 文件起点）</span>
                  <input
                    className="input-box mono"
                    placeholder="live-demo-01"
                    value={projFolderName}
                    onChange={e => setProjFolderName(e.target.value)}
                  />
                </label>
              ) : (
                <label style={{ display: 'flex', flexDirection: 'column', gap: 5, fontSize: 12.5 }}>
                  <span>关联工作目录（本地代码或文档根目录）</span>
                  <select
                    className="select-mini"
                    value={workspaceRepos.some(r => r.path === projCwd) ? projCwd : ''}
                    onChange={e => {
                      if (e.target.value) {
                        setProjCwd(e.target.value);
                        if (!projName.trim()) {
                          setProjName(e.target.value.split(/[\\/]/u).pop() ?? '');
                        }
                      }
                    }}
                  >
                    <option value="">自定义路径或当前默认工作区</option>
                    {workspaceRepos.map(r => (
                      <option key={r.path} value={r.path}>{r.name} ({r.path})</option>
                    ))}
                  </select>
                  <div style={{ display: 'flex', gap: 6 }}>
                    <input
                      className="input-box mono"
                      value={projCwd}
                      onChange={e => setProjCwd(e.target.value)}
                      placeholder={jwsRoot}
                    />
                    {Boolean((window as { workbenchDesktop?: { pickDirectory?: unknown } }).workbenchDesktop?.pickDirectory) && (
                      <button type="button" className="btn-outline" onClick={() => void handlePickDirectory()}>
                        浏览
                      </button>
                    )}
                  </div>
                </label>
              )}

              <label style={{ display: 'flex', flexDirection: 'column', gap: 5, fontSize: 12.5 }}>
                <span>直接派发一句任务目标（填写后立即自动拆解子树并从零开跑！）</span>
                <textarea
                  className="textarea-box"
                  rows={3}
                  placeholder="例如：帮我从零做一个极简风番茄钟与任务看板网页应用，支持自定义时长、音效提示和完成记录。"
                  value={projInitialPrompt}
                  onChange={e => setProjInitialPrompt(e.target.value)}
                />
              </label>

              <label style={{ display: 'flex', flexDirection: 'column', gap: 5, fontSize: 12.5 }}>
                <span>可选：固定预览地址（或任务说明）</span>
                <input
                  className="input-box mono"
                  placeholder="例如：http://127.0.0.1:5173（留空由右侧产品演示自动接管）"
                  value={projPreviewUrl}
                  onChange={e => setProjPreviewUrl(e.target.value)}
                />
              </label>

              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 6 }}>
                <button type="button" className="btn-outline" onClick={() => setNewProjectOpen(false)}>取消</button>
                <button type="button" className="btn-primary" disabled={creating} onClick={() => void handleSubmitNewProject()}>
                  {creating ? '准备中…' : projInitialPrompt.trim() ? '创建并立即自动拆解开跑' : '创建空白大任务'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
      {!narrowViewport && (
        <div
          className={`sidebar-resizer${resizing ? ' dragging' : ''}`}
          role="separator"
          aria-orientation="vertical"
          aria-label="拖动调整项目与会话栏宽度"
          aria-valuenow={sidebarWidth}
          aria-valuemin={SIDEBAR_MIN_WIDTH}
          aria-valuemax={SIDEBAR_MAX_WIDTH}
          tabIndex={0}
          title="拖动调整宽度 · 双击复位"
          onPointerDown={beginResize}
          onPointerMove={moveResize}
          onPointerUp={endResize}
          onPointerCancel={endResize}
          onDoubleClick={() => commitSidebarWidth(SIDEBAR_DEFAULT_WIDTH)}
          onKeyDown={event => {
            if (event.key === 'ArrowLeft') {
              event.preventDefault();
              commitSidebarWidth(sidebarWidth - 16);
            } else if (event.key === 'ArrowRight') {
              event.preventDefault();
              commitSidebarWidth(sidebarWidth + 16);
            } else if (event.key === 'Home') {
              event.preventDefault();
              commitSidebarWidth(SIDEBAR_DEFAULT_WIDTH);
            }
          }}
        >
          {resizing && <span className="sidebar-width-badge">{sidebarWidth}px</span>}
        </div>
      )}
    </aside>
  );
}
