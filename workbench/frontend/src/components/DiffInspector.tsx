import { useEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent } from 'react';
import { studioApi } from '../api';
import type {
  ArtifactMeta,
  DiffFile,
  HmrEvent,
  PipelineThread,
  ReferencedHubItem,
  StudioProject,
  WorkspaceCatalog,
  WorkspaceDiff,
  WorkspaceFileContent,
  WorkspaceFileEntry,
  WorkspaceFileLiveEvent,
} from '../types';
import { MarkdownView } from './MarkdownView';
import { LiveCodeStage } from './LiveCodeStage';
import { WorkbenchIcon } from './AppNavigation';
import { stagePresentationStatus } from '../threadPresentation';
import '../styles/inspector-modes.css';

export type InspectorTab = 'live' | 'browser' | 'docs' | 'code' | 'demo' | 'hmr';

/** 检查器双模式：看过程（AI 怎么干的）/ 看产出（它交出了什么）。 */
export type InspectorMode = 'process' | 'output';

const TABS_BY_MODE: Record<InspectorMode, { id: InspectorTab; label: string }[]> = {
  process: [
    { id: 'live', label: '实况' },
    { id: 'code', label: '代码' },
    { id: 'hmr', label: '热更新' },
  ],
  output: [
    { id: 'browser', label: '浏览器' },
    { id: 'docs', label: '文档' },
    { id: 'demo', label: '产品演示' },
  ],
};

function modeOfTab(tab: InspectorTab): InspectorMode {
  return TABS_BY_MODE.process.some(item => item.id === tab) ? 'process' : 'output';
}

/** 右侧成果栏宽度：未拖过时沿用 CSS 的 34%/48%，拖过之后按 px 记忆在本机。 */
const INSPECTOR_WIDTH_KEY = 'jws-inspector-width';
const INSPECTOR_MIN_WIDTH = 320;
const INSPECTOR_MAX_WIDTH = 760;
/** ≤1100px 时检查器改为浮层（见 workspace.css），此时不允许拖宽。 */
const INSPECTOR_DRAG_MIN_VIEWPORT = 1101;

/** 除成果栏之外必须留给「导航条 + 会话栏 + 会话主区」的宽度，主区再被压扁会话脊就会溢出叠字。 */
const INSPECTOR_RESERVED_WIDTH = 800;

function inspectorUpperBound(): number {
  const viewportLimit = Math.max(INSPECTOR_MIN_WIDTH, window.innerWidth - INSPECTOR_RESERVED_WIDTH);
  return Math.min(INSPECTOR_MAX_WIDTH, viewportLimit);
}

function clampInspectorWidth(value: number): number {
  return Math.min(Math.max(Math.round(value), INSPECTOR_MIN_WIDTH), inspectorUpperBound());
}

function readStoredInspectorWidth(): number | null {
  try {
    const raw = localStorage.getItem(INSPECTOR_WIDTH_KEY);
    if (raw === null) return null;
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed > 0 ? clampInspectorWidth(parsed) : null;
  } catch {
    return null;
  }
}

interface Props {
  onClose: () => void;
  project: StudioProject | null;
  activeThread: PipelineThread | null;
  commanderThread: PipelineThread | null;
  threadId: string | null;
  cwd: string;
  previewToken: string;
  diff: WorkspaceDiff | null;
  artifacts: ArtifactMeta[];
  hmrEvents: HmrEvent[];
  liveFileEvent: WorkspaceFileLiveEvent | null;
  liveFeed: WorkspaceFileLiveEvent[];
  autoDirector: boolean;
  activeTab: InspectorTab;
  selectedArtifact: string | null;
  wideDisplay: boolean;
  onToggleAutoDirector: () => void;
  onToggleWideDisplay: () => void;
  onTabChange: (tab: InspectorTab) => void;
  onSelectArtifact: (name: string) => void;
  onSelectThread: (id: string) => void;
  onRefreshDiff: () => void;
  onPageDiff: (offset: number) => void;
  /** 按路径拉取单个文件的完整 Diff（含截断标识），用于逐文件核查。 */
  onLoadDiffFile?: (path: string) => Promise<WorkspaceDiff | null>;
  onSaveProjectPreview: (patch: { previewUrl?: string | null; demoEntry?: string | null }) => Promise<void>;
  onCiteToThread: (item: ReferencedHubItem) => void;
}

function fmtTime(ts: number): string {
  return new Date(ts).toLocaleTimeString('zh-CN', { hour12: false });
}

function fmtBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function normalizeHttpUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const withProto = /^https?:\/\//iu.test(trimmed) ? trimmed : `http://${trimmed}`;
  try {
    const u = new URL(withProto);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return u.href;
  } catch {
    return null;
  }
}

export function DiffInspector({
  onClose,
  project,
  activeThread,
  commanderThread,
  threadId,
  cwd,
  previewToken,
  diff,
  artifacts,
  hmrEvents,
  liveFileEvent,
  liveFeed,
  autoDirector,
  activeTab,
  selectedArtifact,
  wideDisplay,
  onToggleAutoDirector,
  onToggleWideDisplay,
  onTabChange,
  onSelectArtifact,
  onSelectThread,
  onRefreshDiff,
  onPageDiff,
  onLoadDiffFile,
  onSaveProjectPreview,
  onCiteToThread,
}: Props) {
  // Code tab state: Diff vs File Explorer
  const [codeSubView, setCodeSubView] = useState<'diff' | 'files'>('files');
  const [selectedDiffFile, setSelectedDiffFile] = useState<string | null>(null);
  // 逐文件按需拉取的完整 Diff；为 null 时回退到分页列表里的摘要内容。
  const [focusedDiffFile, setFocusedDiffFile] = useState<DiffFile | null>(null);
  const [focusedDiffError, setFocusedDiffError] = useState<string | null>(null);
  // 逐文件请求序号，用于丢弃过期回调。
  const diffFileSeq = useRef(0);
  const [browseDir, setBrowseDir] = useState('');
  const [dirEntries, setDirEntries] = useState<WorkspaceFileEntry[]>([]);
  const [openedCodePath, setOpenedCodePath] = useState<string | null>(null);
  const [openedCodeFile, setOpenedCodeFile] = useState<WorkspaceFileContent | null>(null);
  const [filesLoading, setFilesLoading] = useState(false);

  // Docs tab state: Workspace Docs vs Stage Reports
  const [docsSubView, setDocsSubView] = useState<'workspace' | 'artifacts'>('workspace');
  const [selectedDocPath, setSelectedDocPath] = useState<string | null>(null);
  const [docFileContent, setDocFileContent] = useState<WorkspaceFileContent | null>(null);
  const [docRawMode, setDocRawMode] = useState(false);
  const [artifactContent, setArtifactContent] = useState('');
  const [artifactLoading, setArtifactLoading] = useState(false);

  // 双模式：模式跟随当前 tab 推导，点模式时回到该模式上次停留的 tab
  const [inspectorMode, setInspectorMode] = useState<InspectorMode>(() => modeOfTab(activeTab));
  const lastTabByMode = useRef<Record<InspectorMode, InspectorTab>>({
    process: modeOfTab(activeTab) === 'process' ? activeTab : 'live',
    output: modeOfTab(activeTab) === 'output' ? activeTab : 'browser',
  });

  // 右侧成果栏宽度：null = 用 CSS 默认宽度（普通 34% / 加宽 48%）
  const [inspectorWidth, setInspectorWidth] = useState<number | null>(readStoredInspectorWidth);
  const [inspectorResizing, setInspectorResizing] = useState(false);
  const [canDragInspector, setCanDragInspector] = useState(() => window.innerWidth >= INSPECTOR_DRAG_MIN_VIEWPORT);
  const inspectorRef = useRef<HTMLElement | null>(null);
  const inspectorDragOrigin = useRef<{ x: number; width: number } | null>(null);

  useEffect(() => {
    const onViewportResize = () => {
      setCanDragInspector(window.innerWidth >= INSPECTOR_DRAG_MIN_VIEWPORT);
      setInspectorWidth(current => (current === null ? null : clampInspectorWidth(current)));
    };
    window.addEventListener('resize', onViewportResize);
    return () => window.removeEventListener('resize', onViewportResize);
  }, []);

  useEffect(() => {
    document.body.classList.toggle('inspector-resizing', inspectorResizing);
    return () => { document.body.classList.remove('inspector-resizing'); };
  }, [inspectorResizing]);

  const persistInspectorWidth = (next: number | null) => {
    setInspectorWidth(next);
    try {
      if (next === null) localStorage.removeItem(INSPECTOR_WIDTH_KEY);
      else localStorage.setItem(INSPECTOR_WIDTH_KEY, String(next));
    } catch { /* 隐私模式下忽略 */ }
  };

  const beginInspectorResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    const measured = inspectorRef.current?.getBoundingClientRect().width;
    inspectorDragOrigin.current = {
      x: event.clientX,
      width: inspectorWidth ?? (measured !== undefined ? Math.round(measured) : 420),
    };
    setInspectorResizing(true);
  };

  // 把手在左边缘：鼠标左移 = 变宽
  const moveInspectorResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    const origin = inspectorDragOrigin.current;
    if (!origin) return;
    setInspectorWidth(clampInspectorWidth(origin.width + (origin.x - event.clientX)));
  };

  const endInspectorResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!inspectorDragOrigin.current) return;
    inspectorDragOrigin.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    setInspectorResizing(false);
    setInspectorWidth(current => {
      if (current === null) return null;
      const clamped = clampInspectorWidth(current);
      try { localStorage.setItem(INSPECTOR_WIDTH_KEY, String(clamped)); } catch { /* 忽略 */ }
      return clamped;
    });
  };

  const stepInspectorWidth = (delta: number) => {
    const current = inspectorWidth ?? Math.round(inspectorRef.current?.getBoundingClientRect().width ?? 420);
    persistInspectorWidth(clampInspectorWidth(current + delta));
  };

  useEffect(() => {
    const mode = modeOfTab(activeTab);
    lastTabByMode.current[mode] = activeTab;
    setInspectorMode(mode);
  }, [activeTab]);

  const switchMode = (next: InspectorMode) => {
    if (next === inspectorMode) return;
    setInspectorMode(next);
    onTabChange(lastTabByMode.current[next]);
  };

  // Catalog (Docs + Demos)
  const [catalog, setCatalog] = useState<WorkspaceCatalog>({ cwd, docs: [], demos: [] });
  const [catalogError, setCatalogError] = useState<string | null>(null);

  // Browser tab state
  const [browserInput, setBrowserInput] = useState(project?.previewUrl ?? 'http://127.0.0.1:5173');
  const [browserSrc, setBrowserSrc] = useState(project?.previewUrl ?? '');
  const [browserReloadKey, setBrowserReloadKey] = useState(0);

  // Product Demo tab state
  const [demoMode, setDemoMode] = useState<'asset' | 'url'>(project?.previewUrl || activeThread?.previewUrl ? 'url' : 'asset');
  const [liveStageMode, setLiveStageMode] = useState<'auto' | 'blank' | 'self'>('auto');
  const [selfReloadKey, setSelfReloadKey] = useState(0);
  const [selectedDemoPath, setSelectedDemoPath] = useState<string | null>(project?.demoEntry ?? null);
  const [demoUrlInput, setDemoUrlInput] = useState(project?.previewUrl ?? '');
  const [demoReloadKey, setDemoReloadKey] = useState(0);

  const files = diff?.files ?? [];
  const summaryDiffFile = files.find(f => f.path === selectedDiffFile) ?? files[0] ?? null;
  // 优先展示按需拉取到的完整内容；路径不一致（切换了文件或刷新了列表）时回退到分页摘要。
  const activeDiffFile =
    focusedDiffFile && focusedDiffFile.path === summaryDiffFile?.path ? focusedDiffFile : summaryDiffFile;

  const loadDiffFile = (path: string) => {
    setSelectedDiffFile(path);
    setFocusedDiffError(null);
    if (!onLoadDiffFile) {
      setFocusedDiffFile(null);
      return;
    }
    // 连续点击不同文件时，只接受最后一次请求的结果，避免旧请求的错误串显到新文件上。
    const seq = ++diffFileSeq.current;
    void onLoadDiffFile(path)
      .then(res => {
        if (seq !== diffFileSeq.current) return;
        const next = res?.files.find(f => f.path === path) ?? null;
        setFocusedDiffFile(next);
        if (!next) setFocusedDiffError('未能读取该文件的完整 Diff。');
      })
      .catch((err: unknown) => {
        if (seq !== diffFileSeq.current) return;
        setFocusedDiffFile(null);
        setFocusedDiffError(err instanceof Error ? err.message : String(err));
      });
  };

  useEffect(() => {
    // 切换分页或刷新列表后，旧的单文件内容不再对应当前视图。
    setFocusedDiffFile(null);
    setFocusedDiffError(null);
  }, [diff?.cwd, diff?.offset, diff?.totalFiles]);

  useEffect(() => {
    if (files.length > 0 && codeSubView === 'files' && !openedCodePath) {
      setCodeSubView('diff');
    }
  }, [diff?.cwd, files.length]);

  useEffect(() => {
    const nextUrl = project?.previewUrl ?? '';
    setBrowserInput(nextUrl || 'http://127.0.0.1:5173');
    setBrowserSrc(nextUrl);
    setDemoUrlInput(nextUrl);
    setSelectedDemoPath(project?.demoEntry ?? null);
  }, [project?.id, project?.previewUrl, project?.demoEntry]);

  const loadCatalog = () => {
    setCatalogError(null);
    void studioApi.catalog(cwd)
      .then(res => {
        setCatalog(res);
        if (res.docs.length > 0) {
          setSelectedDocPath(prev => (prev && res.docs.some(d => d.path === prev) ? prev : res.docs[0].path));
        } else {
          setSelectedDocPath(null);
        }
        if (res.demos.length > 0) {
          setSelectedDemoPath(prev => {
            if (prev && res.demos.some(d => d.path === prev)) return prev;
            if (project?.demoEntry && res.demos.some(d => d.path === project.demoEntry)) return project.demoEntry;
            return res.demos[0].path;
          });
        } else {
          setDemoMode('url');
        }
      })
      .catch(err => setCatalogError(err instanceof Error ? err.message : '扫描工作区资料失败'));
  };

  const loadDir = (relDir: string) => {
    setFilesLoading(true);
    void studioApi.listFiles(cwd, relDir)
      .then(res => {
        setBrowseDir(res.path);
        setDirEntries(res.entries);
      })
      .catch(() => setDirEntries([]))
      .finally(() => setFilesLoading(false));
  };

  const openWorkspaceFile = (relPath: string) => {
    setOpenedCodePath(relPath);
    void studioApi.readFile(cwd, relPath)
      .then(setOpenedCodeFile)
      .catch(err => {
        setOpenedCodeFile({
          path: relPath,
          name: relPath.split('/').pop() ?? relPath,
          ext: '',
          size: 0,
          isBinary: false,
          isPreviewable: false,
          truncated: false,
          content: err instanceof Error ? err.message : '读取失败',
        });
      });
  };

  useEffect(() => {
    setBrowseDir('');
    setOpenedCodePath(null);
    setOpenedCodeFile(null);
    setSelectedDocPath(null);
    setDocFileContent(null);
    loadCatalog();
    loadDir('');
  }, [cwd]);

  useEffect(() => {
    if (!liveFileEvent || liveFileEvent.cwd.toLowerCase() !== cwd.toLowerCase()) return;
    loadCatalog();
    loadDir(browseDir);
    onRefreshDiff();
    setSelfReloadKey(k => k + 1);

    if (!autoDirector) return;
    const relPath = liveFileEvent.path;
    const lower = relPath.toLowerCase();
    if (/\.(?:html?|svg|png|jpe?g|webp|gif)$/u.test(lower)) {
      setSelectedDemoPath(relPath);
      setDemoMode('asset');
      setDemoReloadKey(k => k + 1);
      if (activeTab !== 'live') onTabChange('demo');
    } else if (/\.(?:md|markdown|txt)$/u.test(lower)) {
      setSelectedDocPath(relPath);
      setDocsSubView('workspace');
      if (activeTab !== 'demo' && activeTab !== 'live') onTabChange('docs');
    } else {
      setCodeSubView('files');
      openWorkspaceFile(relPath);
      if (activeTab === 'hmr') onTabChange('code');
    }
  }, [liveFileEvent]);

  useEffect(() => {
    if (!selectedDocPath || catalog.cwd !== cwd) {
      setDocFileContent(null);
      return;
    }
    let alive = true;
    void studioApi.readFile(cwd, selectedDocPath)
      .then(res => { if (alive) setDocFileContent(res); })
      .catch(() => { if (alive) setDocFileContent(null); });
    return () => { alive = false; };
  }, [cwd, selectedDocPath, catalog.cwd]);

  useEffect(() => {
    const resolvedName = selectedArtifact ?? artifacts.at(-1)?.name ?? null;
    if (!threadId || !resolvedName) {
      setArtifactContent('');
      return;
    }
    if (selectedArtifact) {
      setDocsSubView('artifacts');
    }
    let alive = true;
    setArtifactLoading(true);
    void studioApi.readArtifact(threadId, resolvedName)
      .then(res => { if (alive) setArtifactContent(res.content); })
      .catch(err => { if (alive) setArtifactContent(err instanceof Error ? err.message : '无法读取文档'); })
      .finally(() => { if (alive) setArtifactLoading(false); });
    return () => { alive = false; };
  }, [threadId, selectedArtifact, artifacts]);

  const activeDemoItem = useMemo(
    () => catalog.demos.find(d => d.path === selectedDemoPath) ?? catalog.demos[0] ?? null,
    [catalog.demos, selectedDemoPath],
  );

  const demoPreviewSrc = activeDemoItem && previewToken
    ? studioApi.buildPreviewUrl(previewToken, cwd, activeDemoItem.path)
    : '';

  const handleBrowserGo = (raw = browserInput) => {
    const valid = normalizeHttpUrl(raw);
    if (!valid) return;
    setBrowserInput(valid);
    setBrowserSrc(valid);
    setBrowserReloadKey(k => k + 1);
  };

  const breadcrumbs = browseDir ? browseDir.split('/').filter(Boolean) : [];
  const liveThread = commanderThread ?? activeThread;
  const liveStages = (liveThread?.stages ?? []).map(stage => ({ ...stage, status: stagePresentationStatus(stage, liveThread?.status ?? 'idle') }));
  const runningStage = (commanderThread ?? activeThread)?.status === 'running' ? liveStages.find(s => s.status === 'running') ?? null : null;
  const completedStagesCount = liveStages.filter(s => s.status === 'completed').length;
  const projectFeed = liveFeed.filter(e => e.cwd.toLowerCase() === cwd.toLowerCase());

  return (
    <aside
      ref={inspectorRef}
      className={`inspector-column${wideDisplay ? ' wide' : ''}${inspectorResizing ? ' resizing' : ''}`}
      aria-label="成果与文件"
      id="workspace-inspector"
      style={inspectorWidth !== null && canDragInspector
        ? ({ '--inspector-w': `${inspectorWidth}px`, '--inspector-max-w': `${inspectorWidth}px` } as CSSProperties)
        : undefined}
    >
      {canDragInspector && (
        <div
          className={`inspector-resizer${inspectorResizing ? ' dragging' : ''}`}
          role="separator"
          aria-orientation="vertical"
          aria-label="拖动调整成果栏宽度"
          aria-valuenow={inspectorWidth ?? undefined}
          aria-valuemin={INSPECTOR_MIN_WIDTH}
          aria-valuemax={inspectorUpperBound()}
          tabIndex={0}
          title="拖动调整宽度 · 双击恢复默认"
          onPointerDown={beginInspectorResize}
          onPointerMove={moveInspectorResize}
          onPointerUp={endInspectorResize}
          onPointerCancel={endInspectorResize}
          onDoubleClick={() => persistInspectorWidth(null)}
          onKeyDown={event => {
            if (event.key === 'ArrowLeft') {
              event.preventDefault();
              stepInspectorWidth(16);
            } else if (event.key === 'ArrowRight') {
              event.preventDefault();
              stepInspectorWidth(-16);
            } else if (event.key === 'Home') {
              event.preventDefault();
              persistInspectorWidth(null);
            }
          }}
        >
          {inspectorResizing && <span className="sidebar-width-badge">{inspectorWidth ?? 0}px</span>}
        </div>
      )}
      <div className="inspector-heading">
        <strong>成果与文件</strong>
        <span>{project?.name ?? '当前工作区'}</span>
        <div className="inspector-actions">
          <button
            type="button"
            className={`insp-icon-btn${autoDirector ? ' active' : ''}`}
            title={`自动导播：${autoDirector ? '开（产出变化时自动切换右侧视图）' : '关'}`}
            aria-pressed={autoDirector}
            onClick={onToggleAutoDirector}
          >
            <WorkbenchIcon name="broadcast" size={16} />
          </button>
          <button
            type="button"
            className="insp-icon-btn"
            title={wideDisplay ? '恢复标准宽度' : '加宽显示面板'}
            aria-pressed={wideDisplay}
            onClick={onToggleWideDisplay}
          >
            <WorkbenchIcon name="panel" size={16} />
          </button>
          <button type="button" className="insp-icon-btn" aria-label="关闭成果面板" title="关闭成果面板" onClick={onClose}>
            <WorkbenchIcon name="close" size={16} />
          </button>
        </div>
      </div>
      <div className="insp-modes" role="tablist" aria-label="检查器模式">
        <button
          type="button"
          role="tab"
          aria-selected={inspectorMode === 'process'}
          className={`insp-mode${inspectorMode === 'process' ? ' active' : ''}`}
          onClick={() => switchMode('process')}
          title="看过程：它正在怎么干（实况 / 代码 / 热更新）"
        >
          <span>看过程</span>
          {activeThread?.status === 'running' && <span className="dot busy" />}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={inspectorMode === 'output'}
          className={`insp-mode${inspectorMode === 'output' ? ' active' : ''}`}
          onClick={() => switchMode('output')}
          title="看产出：它交出了什么（浏览器 / 文档 / 产品演示）"
        >
          <span>看产出</span>
        </button>
      </div>
      <div className="insp-tabs insp-tabs-sub" role="tablist" aria-label="成果视图">
        {TABS_BY_MODE[inspectorMode].map(item => (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={activeTab === item.id}
            className={`insp-tab${activeTab === item.id ? ' active' : ''}`}
            onClick={() => onTabChange(item.id)}
          >
            {item.id === 'live' && activeThread?.status === 'running' && <span className="dot busy" />}
            <span>{item.label}</span>
          </button>
        ))}
      </div>

      {/* ── 0. 从无到有演播实况（支持空白画布 & 工作台实时镜像） ──── */}
      {activeTab === 'live' && (
        <>
          <div className="insp-subbar">
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              <button
                type="button"
                className={`file-pill${liveStageMode === 'auto' ? ' active' : ''}`}
                onClick={() => setLiveStageMode('auto')}
              >
                综合实况
              </button>
              <button
                type="button"
                className={`file-pill${liveStageMode === 'blank' ? ' active' : ''}`}
                onClick={() => setLiveStageMode('blank')}
              >
                空白画布 (从0生长)
              </button>
              <button
                type="button"
                className={`file-pill${liveStageMode === 'self' ? ' active' : ''}`}
                onClick={() => setLiveStageMode('self')}
              >
                实时改工作台 (Self-Live)
              </button>
            </div>
            <div style={{ display: 'flex', gap: 6 }}>
              {liveStageMode === 'self' && (
                <button type="button" className="btn-outline" onClick={() => setSelfReloadKey(k => k + 1)}>
                  刷新工作台镜像
                </button>
              )}
              {liveStageMode === 'blank' && demoPreviewSrc && (
                <button type="button" className="btn-outline" onClick={() => setDemoReloadKey(k => k + 1)}>
                  重载画布
                </button>
              )}
            </div>
          </div>

          {liveStageMode === 'self' ? (
            <div className="insp-frame-wrap" style={{ position: 'relative' }}>
              {typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('selfPreview') === '1' ? (
                <div style={{ padding: 28, color: 'var(--muted)', fontSize: 13 }}>
                  当前已处于工作台实时镜像视图内部，修改 `workbench/frontend/src/` 代码后会通过 Vite HMR 实时变样。
                </div>
              ) : (
                <>
                  <iframe
                    key={`self-${selfReloadKey}`}
                    src={`${window.location.origin}${window.location.pathname}?selfPreview=1`}
                    title="工作台自身实时热更新镜像"
                    className="insp-iframe"
                  />
                  {liveFileEvent && (
                    <div
                      style={{
                        position: 'absolute',
                        bottom: 12,
                        right: 12,
                        padding: '6px 12px',
                        borderRadius: 999,
                        background: 'rgba(28, 25, 23, 0.88)',
                        color: '#fff',
                        fontSize: 11.5,
                        pointerEvents: 'none',
                      }}
                    >
                      刚刚变更：{liveFileEvent.path}
                    </div>
                  )}
                </>
              )}
            </div>
          ) : liveStageMode === 'blank' ? (
            <div className="insp-frame-wrap" style={{ position: 'relative', background: 'var(--panel)' }}>
              {demoPreviewSrc && activeDemoItem ? (
                <>
                  <iframe
                    key={`blank-${demoPreviewSrc}-${demoReloadKey}`}
                    src={demoPreviewSrc}
                    title={activeDemoItem.path}
                    className="insp-iframe"
                  />
                  <div
                    style={{
                      position: 'absolute',
                      bottom: 12,
                      right: 12,
                      padding: '6px 12px',
                      borderRadius: 999,
                      background: 'rgba(28, 25, 23, 0.88)',
                      color: '#fff',
                      fontSize: 11.5,
                      pointerEvents: 'none',
                    }}
                  >
                    实时呈现：{activeDemoItem.path}
                  </div>
                </>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', height: '100%', padding: 32, textAlign: 'center', color: 'var(--muted)' }}>
                  <div style={{ fontSize: 15, fontWeight: 600, color: 'var(--ink)', marginBottom: 8 }}>空白直播画布已就绪</div>
                  <div style={{ fontSize: 12.5, maxWidth: 380, lineHeight: 1.6 }}>
                    目前右侧保持干净空白。只要左侧 AI 自动链路生成了第一个 HTML / SVG / 图片文件，这里会立刻自动渲染出真实界面；如果你正在改造工作台自身，可点上方「实时改工作台 (Self-Live)」。
                  </div>
                </div>
              )}
            </div>
          ) : (
            <div className="insp-scroll">
              <div className="live-stage-container">
                {/* 直播时观众第一眼要看到的就是「代码改了哪几行」，所以舞台放在最上方。 */}
                <LiveCodeStage
                  cwd={cwd}
                  threadId={threadId}
                  liveFileEvent={liveFileEvent}
                  liveFeed={liveFeed}
                  onOpenFullDiff={path => { loadDiffFile(path); onTabChange('code'); }}
                  fallbackPath={summaryDiffFile?.path ?? null}
                />
                <div className="card-panel">
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10 }}>
                    <div>
                      <h3 style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        {activeThread?.status === 'running' && <span className="dot busy" />}
                        <span>{project?.name ?? '当前任务'} · 从无到有直播实况</span>
                      </h3>
                      <p style={{ fontSize: 12, color: 'var(--muted)', marginTop: 3 }}>
                        <span className="mono">{cwd}</span>
                      </p>
                    </div>
                    <div style={{ display: 'flex', gap: 6 }}>
                      <span className="badge-soft">文档 {catalog.docs.length}</span>
                      <span className="badge-soft">演示 {catalog.demos.length}</span>
                      <span className="badge-soft">改动 {files.length}</span>
                    </div>
                  </div>

                  {liveStages.length > 0 && (
                    <div className="live-checklist">
                      <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--ink-2)' }}>
                        自动拆解进度 ({completedStagesCount}/{liveStages.length})
                      </div>
                      {liveStages.map(st => (
                        <div key={st.id} className={`live-step-row ${st.status}`}>
                          <span className={`dot ${st.status === 'running' ? 'busy' : st.status === 'completed' ? 'ok' : st.status === 'failed' ? 'err' : ''}`} />
                          <div style={{ flex: 1, minWidth: 0 }}>
                            <div style={{ fontSize: 12.5, fontWeight: 500 }}>{st.title}</div>
                            {(st.liveText || st.summary) && (
                              <div style={{ fontSize: 11.5, color: 'var(--muted)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                {st.status === 'running' ? st.liveText : st.summary}
                              </div>
                            )}
                          </div>
                          {st.childThreadId && (
                            <button type="button" className="btn-outline" style={{ height: 24, fontSize: 11 }} onClick={() => onSelectThread(st.childThreadId!)}>
                              看子会话
                            </button>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                <div className="card-panel">
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <h3>文件诞生与产品演进时间线</h3>
                    {catalog.demos.length > 0 && (
                      <button type="button" className="btn-primary" style={{ height: 26, fontSize: 11.5 }} onClick={() => onTabChange('demo')}>
                        立即看产品演示 ({catalog.demos.length})
                      </button>
                    )}
                  </div>

                  {projectFeed.length === 0 && catalog.docs.length === 0 && catalog.demos.length === 0 ? (
                    <div className="live-zero-box">
                      <div style={{ fontSize: 14, fontWeight: 600 }}>起点状态 · 等待任务派发</div>
                      <p style={{ fontSize: 12.5, color: 'var(--muted)' }}>
                        工作区尚未产生文件。一旦在中间或左侧派发任务，这里会按顺序记录每份文档、源码与交互界面如何从无到有逐步诞生，并在页面生成后自动切入「产品演示」。
                      </p>
                    </div>
                  ) : (
                    <div className="live-file-feed">
                      {projectFeed.map((ev, idx) => (
                        <button
                          key={`${ev.at}-${ev.path}-${idx}`}
                          type="button"
                          className="live-feed-row"
                          onClick={() => {
                            const lower = ev.path.toLowerCase();
                            if (/\.(?:html?|svg|png|jpe?g|webp|gif)$/u.test(lower)) {
                              setSelectedDemoPath(ev.path);
                              setDemoMode('asset');
                              onTabChange('demo');
                            } else if (/\.(?:md|markdown|txt)$/u.test(lower)) {
                              setSelectedDocPath(ev.path);
                              setDocsSubView('workspace');
                              onTabChange('docs');
                            } else {
                              setCodeSubView('files');
                              openWorkspaceFile(ev.path);
                              onTabChange('code');
                            }
                          }}
                        >
                          <span className="badge-soft">{ev.action === 'write' ? '新建/覆盖' : '更新'}</span>
                          <span className="mono" style={{ flex: 1, textAlign: 'left' }}>{ev.path}</span>
                          <span style={{ fontSize: 11, color: 'var(--muted)' }}>{fmtTime(ev.at)}</span>
                        </button>
                      ))}

                      {catalog.demos.map(item => (
                        <button
                          key={`demo-${item.path}`}
                          type="button"
                          className="live-feed-row"
                          onClick={() => {
                            setSelectedDemoPath(item.path);
                            setDemoMode('asset');
                            onTabChange('demo');
                          }}
                        >
                          <span className="badge-soft" style={{ color: 'var(--blue)' }}>演示</span>
                          <span className="mono" style={{ flex: 1, textAlign: 'left' }}>{item.path}</span>
                          <span style={{ fontSize: 11, color: 'var(--muted)' }}>{fmtBytes(item.size)}</span>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}
        </>
      )}

      {/* ── 1. 浏览器展示 ─────────────────────────────────────── */}
      {activeTab === 'browser' && (
        <>
          <div className="insp-browser-bar">
            <div className="insp-address">
              <WorkbenchIcon name="globe" size={14} />
              <input
                className="insp-address-input mono"
                placeholder="输入地址，如 127.0.0.1:5173"
                value={browserInput}
                onChange={e => setBrowserInput(e.target.value)}
                onKeyDown={e => { if (e.key === 'Enter') handleBrowserGo(); }}
                aria-label="预览地址"
                spellCheck={false}
              />
              <button
                type="button"
                className="insp-go-btn"
                title="打开地址"
                aria-label="打开地址"
                onClick={() => handleBrowserGo()}
              >
                <WorkbenchIcon name="arrow-right" size={14} />
              </button>
            </div>
            <button
              type="button"
              className="insp-icon-btn"
              title="刷新页面"
              aria-label="刷新页面"
              disabled={!browserSrc}
              onClick={() => setBrowserReloadKey(k => k + 1)}
            >
              <WorkbenchIcon name="refresh" size={15} />
            </button>
            {browserSrc && (
              <>
                <button
                  type="button"
                  className="insp-icon-btn"
                  title="设为当前项目的默认预览地址"
                  aria-label="设为默认地址"
                  onClick={() => { void onSaveProjectPreview({ previewUrl: browserSrc }); }}
                >
                  <WorkbenchIcon name="pin" size={15} />
                </button>
                <button
                  type="button"
                  className="insp-icon-btn"
                  title="在浏览器新窗口打开"
                  aria-label="在新窗口打开"
                  onClick={() => { window.open(browserSrc, '_blank', 'noopener,noreferrer'); }}
                >
                  <WorkbenchIcon name="external" size={15} />
                </button>
              </>
            )}
          </div>

          <div className="insp-frame-wrap insp-browser-frame">
            {browserSrc ? (
              <iframe
                key={`${browserSrc}-${browserReloadKey}`}
                src={browserSrc}
                title="内置浏览器预览"
                className="insp-iframe"
              />
            ) : (
              <div className="insp-empty">
                <span className="insp-empty-icon"><WorkbenchIcon name="globe" size={22} /></span>
                <strong>在这里预览网页</strong>
                <p>输入本地服务或网页地址，按 Enter 直接内嵌浏览。</p>
                <div className="insp-suggest-row">
                  {[
                    ...(project?.previewUrl ? [{ label: '项目默认地址', url: project.previewUrl }] : []),
                    { label: 'Vite :5173', url: 'http://127.0.0.1:5173/' },
                    { label: 'Web :3000', url: 'http://127.0.0.1:3000/' },
                    { label: 'Preview :4173', url: 'http://127.0.0.1:4173/' },
                  ].map(preset => (
                    <button
                      key={preset.url}
                      type="button"
                      className="insp-suggest"
                      title={preset.url}
                      onClick={() => handleBrowserGo(preset.url)}
                    >
                      {preset.label}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        </>
      )}

      {/* ── 2. 文档展示 ──────────────────────────────────────── */}
      {activeTab === 'docs' && (
        <>
          <div className="insp-subbar insp-subbar-docs">
            <div className="insp-segment" role="group" aria-label="文档来源">
              <button
                type="button"
                aria-pressed={docsSubView === 'workspace'}
                className={`insp-segment-btn${docsSubView === 'workspace' ? ' active' : ''}`}
                onClick={() => setDocsSubView('workspace')}
              >
                项目文档{catalog.docs.length > 0 && <span>{catalog.docs.length}</span>}
              </button>
              <button
                type="button"
                aria-pressed={docsSubView === 'artifacts'}
                className={`insp-segment-btn${docsSubView === 'artifacts' ? ' active' : ''}`}
                onClick={() => setDocsSubView('artifacts')}
              >
                阶段报告{artifacts.length > 0 && <span>{artifacts.length}</span>}
              </button>
            </div>
            <label
              className="insp-doc-select"
              title={docsSubView === 'workspace' ? (selectedDocPath ?? '选择文档') : (selectedArtifact ?? '选择阶段报告')}
            >
              <select
                value={docsSubView === 'workspace' ? (selectedDocPath ?? '') : (selectedArtifact ?? '')}
                onChange={e => {
                  if (docsSubView === 'workspace') setSelectedDocPath(e.target.value);
                  else onSelectArtifact(e.target.value);
                }}
                aria-label={docsSubView === 'workspace' ? '选择项目文档' : '选择阶段报告'}
                disabled={docsSubView === 'workspace' ? catalog.docs.length === 0 : artifacts.length === 0}
              >
                <option value="" disabled>选择文档</option>
                {docsSubView === 'workspace'
                  ? catalog.docs.map(d => <option key={d.path} value={d.path}>{d.path.split('/').pop()}</option>)
                  : artifacts.map(doc => <option key={doc.name} value={doc.name}>{doc.title}</option>)}
              </select>
              <WorkbenchIcon name="chevron-down" size={13} />
            </label>
            <div className="insp-actions">
              {docsSubView === 'workspace' && docFileContent && !docFileContent.isBinary && (
                <>
                  <button
                    type="button"
                    className={`insp-icon-btn${docRawMode ? ' active' : ''}`}
                    title={docRawMode ? '切换为排版预览' : '查看源码原文'}
                    aria-pressed={docRawMode}
                    onClick={() => setDocRawMode(v => !v)}
                  >
                    <WorkbenchIcon name="code" size={15} />
                  </button>
                  <button
                    type="button"
                    className="insp-icon-btn"
                    title="引用到会话"
                    aria-label="引用到会话"
                    onClick={() => onCiteToThread({
                      id: `doc-${cwd}-${docFileContent.path}`,
                      title: `文档 ${docFileContent.path}`,
                      summary: docFileContent.content.slice(0, 2000),
                      app: project?.name ?? '项目文档',
                      source: docFileContent.path,
                    })}
                  >
                    <WorkbenchIcon name="quote" size={15} />
                  </button>
                </>
              )}
              <button type="button" className="insp-icon-btn" title="重新扫描项目文档" aria-label="刷新扫描" onClick={loadCatalog}>
                <WorkbenchIcon name="refresh" size={15} />
              </button>
            </div>
          </div>

          {catalogError && <div className="crypto-banner error" style={{ margin: '8px 12px 0' }}>{catalogError}</div>}

          {docsSubView === 'workspace' ? (
            <div className="insp-scroll">
              {docFileContent ? (
                docRawMode ? (
                  <pre className="doc-viewer mono">{docFileContent.content}</pre>
                ) : (
                  <div className="doc-viewer-rich">
                    <MarkdownView content={docFileContent.content} />
                  </div>
                )
              ) : (
                <div className="insp-placeholder">从上方选择一份项目文档阅读。</div>
              )}
            </div>
          ) : (
            <div className="insp-scroll">
              {artifactLoading ? (
                <div className="insp-placeholder">正在读取文档…</div>
              ) : selectedArtifact ? (
                <div className="doc-viewer-rich">
                  <MarkdownView content={artifactContent} />
                </div>
              ) : (
                <div className="insp-placeholder">选择一个阶段文档查看详细内容。</div>
              )}
            </div>
          )}
        </>
      )}

      {/* ── 3. 代码展示（文件浏览 + Diff） ──────────────────────── */}
      {activeTab === 'code' && (
        <>
          <div className="insp-subbar">
            <div style={{ display: 'flex', gap: 6 }}>
              <button
                type="button"
                className={`file-pill${codeSubView === 'files' ? ' active' : ''}`}
                onClick={() => setCodeSubView('files')}
              >
                文件浏览
              </button>
              <button
                type="button"
                className={`file-pill${codeSubView === 'diff' ? ' active' : ''}`}
                onClick={() => setCodeSubView('diff')}
              >
                改动 Diff {diff && diff.totalFiles > 0 ? `(${diff.totalFiles})` : ''}
              </button>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              {diff && diff.totalFiles > 0 && (
                <span className="mono" style={{ fontSize: 11.5 }}>
                  <span style={{ color: 'var(--green)' }}>+{diff.totalAdditions}</span>
                  {' '}
                  <span style={{ color: 'var(--red)' }}>-{diff.totalDeletions}</span>
                  {diff.truncated && (
                    <span style={{ color: 'var(--muted)', marginLeft: 6 }}>
                      （仅展示 {diff.files.length}/{diff.totalFiles} 个文件）
                    </span>
                  )}
                </span>
              )}
              <button
                type="button"
                className="btn-outline"
                onClick={() => {
                  onRefreshDiff();
                  loadDir(browseDir);
                }}
              >
                刷新
              </button>
            </div>
          </div>

          {codeSubView === 'files' ? (
            <div className="code-browser-split">
              <div className="code-tree-pane">
                <div className="code-breadcrumb mono">
                  <button type="button" className="link-btn" onClick={() => loadDir('')}>
                    根目录
                  </button>
                  {breadcrumbs.map((seg, idx) => {
                    const target = breadcrumbs.slice(0, idx + 1).join('/');
                    return (
                      <span key={target}>
                        {' / '}
                        <button type="button" className="link-btn" onClick={() => loadDir(target)}>
                          {seg}
                        </button>
                      </span>
                    );
                  })}
                </div>
                <div className="code-tree-list">
                  {browseDir && (
                    <button
                      type="button"
                      className="code-entry-row"
                      onClick={() => loadDir(breadcrumbs.slice(0, -1).join('/'))}
                    >
                      <span>📁 .. (上一级)</span>
                    </button>
                  )}
                  {filesLoading ? (
                    <div style={{ padding: 10, fontSize: 12, color: 'var(--muted)' }}>加载目录…</div>
                  ) : (
                    dirEntries.map(entry => (
                      <button
                        key={entry.path}
                        type="button"
                        className={`code-entry-row${openedCodePath === entry.path ? ' active' : ''}`}
                        onClick={() => {
                          if (entry.kind === 'dir') loadDir(entry.path);
                          else openWorkspaceFile(entry.path);
                        }}
                      >
                        <span className="code-entry-name mono">
                          {entry.kind === 'dir' ? '📁 ' : '📄 '}
                          {entry.name}
                        </span>
                        {entry.kind === 'file' && (
                          <span style={{ fontSize: 10.5, color: 'var(--muted)' }}>{fmtBytes(entry.size)}</span>
                        )}
                      </button>
                    ))
                  )}
                </div>
              </div>

              <div className="code-viewer-pane">
                {!openedCodeFile ? (
                  <div style={{ padding: 24, color: 'var(--muted)', fontSize: 13 }}>
                    在左侧点击目录或源码文件查看代码内容；也可点击文件后一键引用到中间会话讨论。
                  </div>
                ) : (
                  <>
                    <div className="insp-subbar">
                      <span className="mono" style={{ color: 'var(--ink)', fontWeight: 600 }}>{openedCodeFile.path}</span>
                      <div style={{ display: 'flex', gap: 6 }}>
                        {openedCodeFile.isPreviewable && (
                          <button
                            type="button"
                            className="btn-outline"
                            onClick={() => {
                              setSelectedDemoPath(openedCodeFile.path);
                              setDemoMode('asset');
                              onTabChange('demo');
                            }}
                          >
                            在演示中打开
                          </button>
                        )}
                        {!openedCodeFile.isBinary && (
                          <button
                            type="button"
                            className="btn-outline"
                            onClick={() => onCiteToThread({
                              id: `code-${cwd}-${openedCodeFile.path}`,
                              title: `代码 ${openedCodeFile.path}`,
                              summary: openedCodeFile.content.slice(0, 2200),
                              app: project?.name ?? '代码库',
                              source: openedCodeFile.path,
                            })}
                          >
                            引用到会话
                          </button>
                        )}
                      </div>
                    </div>
                    <div className="insp-scroll">
                      {openedCodeFile.isBinary ? (
                        <div style={{ padding: 20, color: 'var(--muted)', fontSize: 13 }}>
                          该文件为二进制格式 ({openedCodeFile.ext || 'binary'} · {fmtBytes(openedCodeFile.size)})。
                          {openedCodeFile.isPreviewable && '可点击上方「在演示中打开」查看预览。'}
                        </div>
                      ) : (
                        <div className="diff-table mono">
                          {openedCodeFile.content.split(/\r?\n/u).map((line, idx) => (
                            <div key={idx} className="diff-line">
                              <span className="diff-no">{idx + 1}</span>
                              <span className="diff-text">{line}</span>
                            </div>
                          ))}
                          {openedCodeFile.truncated && (
                            <div style={{ padding: 10, color: 'var(--muted)', fontSize: 12 }}>
                              文件较大，仅展示前 300 KB 内容。
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  </>
                )}
              </div>
            </div>
          ) : (
            <>
              {diff && diff.totalFiles > diff.files.length && (
                <div className="file-pill-row" style={{ alignItems: 'center' }}>
                  <span className="mono" style={{ fontSize: 11.5, color: 'var(--muted)' }}>
                    第 {diff.offset + 1}–{diff.offset + diff.files.length} 个 / 共 {diff.totalFiles} 个
                  </span>
                  <button
                    type="button"
                    className="btn-outline"
                    disabled={diff.offset <= 0}
                    onClick={() => onPageDiff(Math.max(0, diff.offset - diff.limit))}
                  >
                    上一页
                  </button>
                  <button
                    type="button"
                    className="btn-outline"
                    disabled={diff.offset + diff.files.length >= diff.totalFiles}
                    onClick={() => onPageDiff(diff.offset + diff.limit)}
                  >
                    下一页
                  </button>
                </div>
              )}

              {files.length > 0 && (
                <div className="file-pill-row">
                  {files.map(file => (
                    <button
                      key={file.path}
                      type="button"
                      className={`file-pill${activeDiffFile?.path === file.path ? ' active' : ''}`}
                      onClick={() => loadDiffFile(file.path)}
                      title={file.path}
                    >
                      <span className="mono">{file.path.split('/').pop()}</span>
                      <span style={{ color: 'var(--green)' }}>+{file.additions}</span>
                      {file.deletions > 0 && <span style={{ color: 'var(--red)' }}>-{file.deletions}</span>}
                      {file.ownership === 'preexisting' && (
                        <span style={{ color: 'var(--muted)' }} title="任务开始前已存在的改动，不会被本次交付提交">· 任务前</span>
                      )}
                      {file.ownership === 'unknown' && (
                        <span style={{ color: 'var(--muted)' }} title="缺少任务基线，无法确认改动归属">· 归属未知</span>
                      )}
                    </button>
                  ))}
                </div>
              )}

              <div className="insp-scroll">
                {!diff?.isGitRepo ? (
                  <div style={{ padding: 24, color: 'var(--muted)', fontSize: 13 }}>
                    当前目录不是 Git 仓库，可切换上方「文件浏览」查看代码文件，或在「热更新」标签页查看实时变更。
                  </div>
                ) : !activeDiffFile ? (
                  <div style={{ padding: 24, color: 'var(--muted)', fontSize: 13 }}>
                    工作区当前干净，尚无未提交代码改动。DeepSeek 修改文件后会自动实时刷新；也可切到「文件浏览」直接看源码。
                  </div>
                ) : (
                  <div>
                    <div className="insp-subbar">
                      <b className="mono" style={{ color: 'var(--ink)' }}>{activeDiffFile.path}</b>
                      <span>{activeDiffFile.status}</span>
                      {activeDiffFile.ownership === 'preexisting' && <span style={{ color: 'var(--muted)' }}>任务开始前已有改动</span>}
                      {activeDiffFile.ownership === 'unknown' && <span style={{ color: 'var(--muted)' }}>归属无法确认</span>}
                      {focusedDiffError && <span style={{ color: 'var(--red)' }}>{focusedDiffError}</span>}
                    </div>
                    {activeDiffFile.binary ? (
                      <div style={{ padding: 24, color: 'var(--muted)', fontSize: 13 }}>
                        该文件为二进制内容，无法逐行核对，请通过文件浏览或本地工具确认。
                      </div>
                    ) : (
                    <div className="diff-table mono">
                      {activeDiffFile.lines.map((line, idx) => (
                        <div key={idx} className={`diff-line ${line.kind}`}>
                          <span className="diff-no">
                            {line.kind === 'del' ? line.oldLine : line.newLine ?? ''}
                          </span>
                          <span className="diff-text">
                            {line.kind === 'add' ? '+ ' : line.kind === 'del' ? '- ' : ''}
                            {line.text}
                          </span>
                        </div>
                      ))}
                      {activeDiffFile.truncated && (
                        <div style={{ padding: 10, color: 'var(--muted)', fontSize: 12 }}>
                          内容过长，仅展示前 400 行。
                        </div>
                      )}
                    </div>
                    )}
                  </div>
                )}
              </div>
            </>
          )}
        </>
      )}

      {/* ── 4. 产品演示 ──────────────────────────────────────── */}
      {activeTab === 'demo' && (
        <>
          <div className="insp-subbar">
            <div style={{ display: 'flex', gap: 6 }}>
              <button
                type="button"
                className={`file-pill${demoMode === 'asset' ? ' active' : ''}`}
                onClick={() => setDemoMode('asset')}
              >
                项目演示文件 ({catalog.demos.length})
              </button>
              <button
                type="button"
                className={`file-pill${demoMode === 'url' ? ' active' : ''}`}
                onClick={() => setDemoMode('url')}
              >
                在线/本地服务演示
              </button>
            </div>
            <div style={{ display: 'flex', gap: 6 }}>
              <button type="button" className="btn-outline" onClick={loadCatalog}>刷新</button>
              {demoMode === 'asset' && activeDemoItem && demoPreviewSrc && (
                <>
                  <button
                    type="button"
                    className="btn-outline"
                    onClick={() => setDemoReloadKey(k => k + 1)}
                  >
                    重载
                  </button>
                  <button
                    type="button"
                    className="btn-outline"
                    onClick={() => { void onSaveProjectPreview({ demoEntry: activeDemoItem.path }); }}
                    title="固定为该大任务的默认产品演示入口"
                  >
                    设为默认
                  </button>
                  <button
                    type="button"
                    className="btn-outline"
                    onClick={() => { window.open(demoPreviewSrc, '_blank', 'noopener,noreferrer'); }}
                  >
                    全屏预览
                  </button>
                </>
              )}
            </div>
          </div>

          {demoMode === 'asset' ? (
            <>
              {catalog.demos.length > 0 && (
                <div className="file-pill-row">
                  {catalog.demos.map(item => (
                    <button
                      key={item.path}
                      type="button"
                      className={`file-pill${activeDemoItem?.path === item.path ? ' active' : ''}`}
                      onClick={() => setSelectedDemoPath(item.path)}
                      title={item.path}
                    >
                      <span>{item.kind === 'html' ? '🌐 ' : item.kind === 'video' ? '🎬 ' : '🖼 '}</span>
                      <span className="mono">{item.path}</span>
                    </button>
                  ))}
                </div>
              )}

              <div className="insp-frame-wrap">
                {!activeDemoItem || !demoPreviewSrc ? (
                  <div className="empty-hero" style={{ maxWidth: 440 }}>
                    <h3>当前项目还没有发现可直接渲染的演示产物</h3>
                    <p>
                      在工作区放入 `.html` 原型页面、架构示意图 `.svg`、截图 `.png/.webp` 或 `.mp4` 演示视频（或通过「自动拆解直播」让 DeepSeek 从零构建产品页面），点上方「刷新」或开启「导播」即可在此直接交互预览。
                    </p>
                  </div>
                ) : activeDemoItem.kind === 'html' ? (
                  <iframe
                    key={`${demoPreviewSrc}-${demoReloadKey}`}
                    src={demoPreviewSrc}
                    sandbox="allow-scripts"
                    title={`产品演示 ${activeDemoItem.path}`}
                    className="insp-iframe"
                  />
                ) : activeDemoItem.kind === 'video' ? (
                  <div className="demo-media-stage">
                    <video src={demoPreviewSrc} controls style={{ maxWidth: '100%', maxHeight: '100%', borderRadius: 8 }} />
                  </div>
                ) : (
                  <div className="demo-media-stage">
                    <img
                      src={demoPreviewSrc}
                      alt={activeDemoItem.path}
                      style={{ maxWidth: '100%', maxHeight: '100%', objectFit: 'contain', borderRadius: 8 }}
                    />
                  </div>
                )}
              </div>
              {activeThread?.status === 'running' && (
                <div className="demo-live-footer">
                  <span className="dot busy" />
                  <span>
                    LIVE 正在演化：{runningStage ? runningStage.title : activeThread.title}
                    {runningStage?.liveText ? ` · ${runningStage.liveText}` : ''}
                  </span>
                </div>
              )}
            </>
          ) : (
            <>
              <div className="insp-browser-bar">
                <input
                  className="input-box mono"
                  style={{ flex: 1, height: 28, padding: '2px 8px', fontSize: 12 }}
                  placeholder="输入运行中的产品地址，例如 http://127.0.0.1:5173"
                  value={demoUrlInput}
                  onChange={e => setDemoUrlInput(e.target.value)}
                  onKeyDown={e => {
                    if (e.key === 'Enter') {
                      const valid = normalizeHttpUrl(demoUrlInput);
                      if (valid) {
                        setDemoUrlInput(valid);
                        void onSaveProjectPreview({ previewUrl: valid });
                        setDemoReloadKey(k => k + 1);
                      }
                    }
                  }}
                />
                <button
                  type="button"
                  className="btn-primary"
                  style={{ height: 28 }}
                  onClick={() => {
                    const valid = normalizeHttpUrl(demoUrlInput);
                    if (valid) {
                      setDemoUrlInput(valid);
                      void onSaveProjectPreview({ previewUrl: valid });
                      setDemoReloadKey(k => k + 1);
                    }
                  }}
                >
                  载入并保存
                </button>
              </div>
              <div className="insp-frame-wrap">
                {normalizeHttpUrl(demoUrlInput) ? (
                  <iframe
                    key={`${demoUrlInput}-${demoReloadKey}`}
                    src={normalizeHttpUrl(demoUrlInput)!}
                    title="运行态产品演示"
                    className="insp-iframe"
                  />
                ) : (
                  <div style={{ padding: 24, color: 'var(--muted)', fontSize: 13 }}>
                    填写本地或内网运行中的产品预览 URL，即可直接作为该大任务的实时产品演示台。
                  </div>
                )}
              </div>
            </>
          )}
        </>
      )}

      {/* ── 5. 热更新日志 ────────────────────────────────────── */}
      {activeTab === 'hmr' && (
        <>
          <div className="insp-subbar">
            <span>实时监听 Vite 模块热替换与工作区文件保存</span>
            <span className="mono">{cwd}</span>
          </div>
          <div className="insp-scroll">
            <div className="hmr-list">
              {hmrEvents.length === 0 ? (
                <div style={{ padding: 16, color: 'var(--muted)' }}>等待代码改动或热更新事件…</div>
              ) : (
                hmrEvents.map(ev => (
                  <div key={ev.id} className="hmr-row">
                    <div className="hmr-row-top">
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontWeight: 600 }}>
                        <span className={`dot ${ev.kind === 'error' ? 'err' : ev.kind === 'update' || ev.kind === 'connected' ? 'ok' : 'busy'}`} />
                        <span>{ev.summary}</span>
                      </span>
                      <span className="mono" style={{ color: 'var(--muted)' }}>
                        {fmtTime(ev.timestamp)}{ev.durationMs !== undefined ? ` · ${String(ev.durationMs)}ms` : ''}
                      </span>
                    </div>
                    {ev.modules.length > 0 && (
                      <div className="mono" style={{ fontSize: 11.5, color: 'var(--muted)' }}>
                        {ev.modules.join(', ')}
                      </div>
                    )}
                  </div>
                ))
              )}
            </div>
          </div>
        </>
      )}
    </aside>
  );
}
