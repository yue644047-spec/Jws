import { useEffect, useMemo, useRef, useState } from 'react';
import { hubApi, studioApi } from './api';
import { AppNavigation, VIEW_LABELS, WorkbenchIcon, type NavView } from './components/AppNavigation';
import { AssetHubView } from './components/AssetHubView';
import { VoiceLiveAddonView } from './components/VoiceLiveAddonView';
import { BrainControlView } from './components/BrainControlView';
import { CryptoView } from './components/CryptoView';
import { DirectorView, type DirectorSummary } from './components/DirectorView';
import { DiffInspector, type InspectorTab } from './components/DiffInspector';
import { InboxView, MattersView, MobileView, SettingsView, WorkView } from './components/HubViews';
import { KnowledgeGraphView } from './components/KnowledgeGraphView';
import { LegacyVaultView } from './components/LegacyVaultView';
import { ProjectSessionSidebar } from './components/ProjectSessionSidebar';
import { ProjectManagerView } from './components/ProjectManagerView';
import { ThreadWorkspace } from './components/ThreadWorkspace';
import { LiveInteractionPanel } from './components/LiveInteractionPanel';
import { stagePresentationStatus } from './threadPresentation';
import { buildAncestorChain } from './threadInheritance';
import { DEEPSEEK_MODELS, DEFAULT_DEEPSEEK_MODEL, normalizeDeepSeekModel } from '../../shared/models.ts';
import type {
  HmrEvent,
  PipelineThread,
  ProjectInfo,
  ReferencedHubItem,
  StudioProject,
  ToolAvailability,
  WorkspaceDiff,
  WorkspaceFileLiveEvent,
} from './types';

const REFERENCE_DRAFTS_KEY = 'jws-thread-reference-drafts';
type ReferenceDrafts = Record<string, ReferencedHubItem[]>;
function readReferenceDrafts(): ReferenceDrafts {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(REFERENCE_DRAFTS_KEY) ?? '{}');
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return {};
    return Object.fromEntries(Object.entries(saved).filter(([, refs]) => Array.isArray(refs) && refs.every(ref => ref && typeof ref.id === 'string' && typeof ref.title === 'string' && typeof ref.summary === 'string')));
  } catch { return {}; }
}

export function App() {
  const [view, setView] = useState<NavView>(() => {
    const current = localStorage.getItem('jws-nav-view-v3');
    const legacy = localStorage.getItem('jws-nav-view-v2');
    const raw = current ?? (legacy === 'inbox' ? 'knowledge' : legacy);
    const saved = (raw === 'director' ? 'workspace' : raw) as NavView | null;
    return saved && saved in VIEW_LABELS ? saved : 'workspace';
  });
  const [workspacePane, setWorkspacePane] = useState<'chat' | 'flow' | 'split'>(() => {
    const saved = localStorage.getItem('jws-workspace-pane');
    if (saved === 'chat' || saved === 'flow' || saved === 'split') return saved;
    return window.innerWidth > 1180 ? 'split' : 'chat';
  });
  const [directorSummary, setDirectorSummary] = useState<DirectorSummary | null>(null);
  const [theme, setTheme] = useState<'light' | 'dark'>(() =>
    localStorage.getItem('jws-theme') === 'dark' ? 'dark' : 'light',
  );
  const [sidebarOpen, setSidebarOpen] = useState(() => window.innerWidth > 900);
  // 最左侧图标导航栏可整栏收起，收起后由顶栏按钮重新展开；偏好持久化。
  const [navCollapsed, setNavCollapsed] = useState(() => localStorage.getItem('jws-nav-collapsed') === '1');
  // 宽屏默认展开右侧成果栏，形成「会话在左、浏览器/文档等在右」的并排布局；窄屏保持覆盖式抽屉。
  // 901–1100px 之间成果栏已是浮层而会话栏仍在文档流里，两个一起开会互相压盖，所以首次进入只留一个。
  const [inspectorOpen, setInspectorOpen] = useState(() => {
    const saved = localStorage.getItem('jws-inspector-open');
    const wantsOpen = saved === '1' || (saved !== '1' && saved !== '0' && window.innerWidth > 1100);
    if (!wantsOpen) return false;
    return !(window.innerWidth > 900 && window.innerWidth <= 1100);
  });
  const [wideDisplay, setWideDisplay] = useState(false);
  const [liveBroadcast, setLiveBroadcast] = useState(false);
  const [liveInteractionOpen, setLiveInteractionOpen] = useState(true);
  const [autoDirector, setAutoDirector] = useState(false);
  // 右侧栏每次启动都落在「浏览器」，与 Trae 的预览面板一致；会话内仍可自由切到文档/代码等标签。
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>('browser');
  const [selectedArtifact, setSelectedArtifact] = useState<string | null>(null);
  const [liveFileEvent, setLiveFileEvent] = useState<WorkspaceFileLiveEvent | null>(null);
  const [liveFeed, setLiveFeed] = useState<WorkspaceFileLiveEvent[]>([]);
  const [previewAvailable, setPreviewAvailable] = useState<boolean | null>(null);

  const [booted, setBooted] = useState(false);
  const [bootError, setBootError] = useState<string | null>(null);
  const [bootAttempt, setBootAttempt] = useState(0);
  const [eventsConnected, setEventsConnected] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const moreMenuRef = useRef<HTMLDetailsElement>(null);
  const [devMode, setDevMode] = useState(false);
  const [jwsRoot, setJwsRoot] = useState('D:\\app\\Jws');
  const [previewToken, setPreviewToken] = useState('');
  // 服务端下发的默认模型：新建线程与模型下拉框都用它兜底，避免前端再硬编码。
  const [defaultModel, setDefaultModel] = useState<string>(DEFAULT_DEEPSEEK_MODEL);
  const [availableModels, setAvailableModels] = useState<string[]>([...DEEPSEEK_MODELS]);
  const [projects, setProjects] = useState<ProjectInfo[]>([]);
  const [studioProjects, setStudioProjects] = useState<StudioProject[]>([]);
  const [tools, setTools] = useState<ToolAvailability[]>([]);
  const [threads, setThreads] = useState<PipelineThread[]>([]);
  const [activeProjectId, setActiveProjectId] = useState<string | null>(null);
  const [activeThreadId, setActiveThreadId] = useState<string | null>(null);
  const [diff, setDiff] = useState<WorkspaceDiff | null>(null);
  const [hmrEvents, setHmrEvents] = useState<HmrEvent[]>([]);
  const [hmrFlash, setHmrFlash] = useState(false);

  const [referenceDrafts, setReferenceDrafts] = useState<ReferenceDrafts>(readReferenceDrafts);
  const [openMatters, setOpenMatters] = useState(0);
  const [unreadCrypto, setUnreadCrypto] = useState(0);
  const [vaultTotal, setVaultTotal] = useState(0);

  useEffect(() => {
    localStorage.setItem('jws-nav-view-v3', view);
  }, [view]);

  useEffect(() => {
    localStorage.setItem('jws-workspace-pane', workspacePane);
  }, [workspacePane]);

  // 收起状态单独落盘：写在 effect 里，避免 setState updater 携带副作用。
  useEffect(() => {
    localStorage.setItem('jws-nav-collapsed', navCollapsed ? '1' : '0');
  }, [navCollapsed]);

  // 视口跨过 1100px 断点后重新裁决抽屉归属：901–1100px 下成果栏是浮层、会话栏仍在文档流里，
  // 两者同时打开会把会话主区整片盖住，缩窗口时自动收起会话栏。
  useEffect(() => {
    const reconcileDrawers = () => {
      if (window.innerWidth > 1100 || window.innerWidth <= 900) return;
      if (inspectorOpen) setSidebarOpen(false);
    };
    reconcileDrawers();
    window.addEventListener('resize', reconcileDrawers);
    return () => window.removeEventListener('resize', reconcileDrawers);
  }, [inspectorOpen]);

  useEffect(() => {
    if (activeThreadId) localStorage.setItem('jws-active-thread', activeThreadId);
  }, [activeThreadId]);

  useEffect(() => {
    const onEscape = (event: KeyboardEvent) => {
      // Ctrl/Cmd+Shift+B 切换最左侧导航栏，光标在输入框里也生效。
      if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key.toLowerCase() === 'b') {
        event.preventDefault();
        setNavCollapsed(prev => !prev);
        return;
      }
      if (event.key !== 'Escape') return;
      // 宽屏下右侧栏是与会话并排的常驻列，Esc 只关闭窄屏抽屉，避免误收起。
      if (window.innerWidth <= 1100) setInspectorOpen(false);
      if (window.innerWidth <= 900) setSidebarOpen(false);
      if (moreMenuRef.current) moreMenuRef.current.open = false;
    };
    const onOutsideClick = (event: PointerEvent) => {
      if (moreMenuRef.current && !moreMenuRef.current.contains(event.target as Node)) moreMenuRef.current.open = false;
    };
    window.addEventListener('keydown', onEscape);
    window.addEventListener('pointerdown', onOutsideClick);
    return () => {
      window.removeEventListener('keydown', onEscape);
      window.removeEventListener('pointerdown', onOutsideClick);
    };
  }, []);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem('jws-theme', theme);
    const desktopBridge = (window as { workbenchDesktop?: { setTitleBarTheme?: (dark: boolean) => void } }).workbenchDesktop;
    desktopBridge?.setTitleBarTheme?.(theme === 'dark');
  }, [theme]);

  const activeThread = useMemo(
    () => threads.find(t => t.id === activeThreadId) ?? threads[0] ?? null,
    [threads, activeThreadId],
  );

  const pendingRefs = activeThread ? referenceDrafts[activeThread.id] ?? [] : [];
  const updateReferenceDraft = (threadId: string, update: (refs: ReferencedHubItem[]) => ReferencedHubItem[]) => {
    setReferenceDrafts(previous => {
      const next = { ...previous };
      const refs = update(previous[threadId] ?? []);
      if (refs.length) next[threadId] = refs;
      else delete next[threadId];
      return next;
    });
  };
  useEffect(() => {
    try { localStorage.setItem(REFERENCE_DRAFTS_KEY, JSON.stringify(referenceDrafts)); }
    catch { setActionError('引用仍在当前会话中，但无法保存草稿；请在关闭页面前发送。'); }
  }, [referenceDrafts]);

  const activeProject = useMemo(
    () =>
      studioProjects.find(p => p.id === (activeThread?.projectId ?? activeProjectId)) ??
      studioProjects[0] ??
      null,
    [studioProjects, activeThread?.projectId, activeProjectId],
  );

  const parentThread = useMemo(
    () => (activeThread?.parentId ? threads.find(t => t.id === activeThread.parentId) ?? null : null),
    [threads, activeThread?.parentId],
  );

  const ancestorChain = useMemo(
    () => buildAncestorChain(threads, activeThread?.id),
    [threads, activeThread?.id],
  );

  const commanderThread = useMemo(
    () => (parentThread?.mode === 'autopilot' ? parentThread : activeThread),
    [parentThread, activeThread],
  );

  const activeCwd = activeThread?.cwd ?? activeProject?.cwd ?? jwsRoot;
  const activeProjectLabel = activeProject?.name ?? activeThread?.projectName ?? '当前工作区';
  const latestUserPrompt = useMemo(() => {
    if (!activeThread?.messages?.length) return undefined;
    for (let i = activeThread.messages.length - 1; i >= 0; i--) {
      const msg = activeThread.messages[i];
      if (msg && msg.role === 'user' && msg.text.trim()) return msg.text.trim();
    }
    return undefined;
  }, [activeThread?.messages]);
  const previewChangedAt = liveFileEvent?.cwd.toLowerCase() === activeCwd.toLowerCase() && /\.html?$/iu.test(liveFileEvent.path) ? liveFileEvent.at : 0;

  useEffect(() => {
    setDirectorSummary(null);
  }, [activeCwd]);

  useEffect(() => {
    if (!booted) return;
    if (activeProject?.previewUrl || activeProject?.demoEntry || activeThread?.previewUrl) {
      setPreviewAvailable(true);
      return;
    }
    let alive = true;
    const timer = window.setTimeout(() => {
      void studioApi.catalog(activeCwd).then(catalog => { if (alive) setPreviewAvailable(catalog.demos.length > 0); }).catch(() => { if (alive) setPreviewAvailable(null); });
    }, 150);
    return () => { alive = false; window.clearTimeout(timer); };
  }, [booted, activeCwd, activeProject?.previewUrl, activeProject?.demoEntry, activeThread?.previewUrl, previewChangedAt]);

  // SSE 回调在挂载时注册一次，用 ref 读取最新的活动线程，避免闭包捕获旧值。
  const activeThreadRef = useRef<string | null>(null);
  activeThreadRef.current = activeThread?.id ?? null;
  // EventSource 首次连接由 bootstrap 负责；之后的每次连接都是服务端重启后的重连。
  const eventsEverConnectedRef = useRef(false);

  /**
   * 服务端进程重启后（`node --watch` 对 workbench/server/*.ts、host.mjs、start.mjs 是整进程重启，
   * 不是代码级热替换），浏览器内存里仍是重启前的线程、阶段与 Diff。
   * 这里只做覆盖式同步，不创建初始会话（那是 bootstrap 的职责），避免重连时凭空多出一个线程。
   */
  const resyncAfterServerRestart = async () => {
    try {
      const boot = await studioApi.bootstrap();
      setDevMode(boot.devMode);
      setJwsRoot(boot.jwsRoot);
      setPreviewToken(boot.previewToken ?? '');
      setDefaultModel(normalizeDeepSeekModel(boot.defaultModel));
      if (Array.isArray(boot.models)) setAvailableModels(boot.models);
      setProjects(boot.projects);
      setStudioProjects(boot.studioProjects ?? []);
      setTools(boot.tools);
      setHmrEvents(boot.hmr);
      setThreads(boot.threads);
      setBootError(null);
      setBooted(true);
      const currentId = activeThreadRef.current;
      const target = boot.threads.find(thread => thread.id === currentId) ?? boot.threads[0] ?? null;
      setActiveThreadId(target?.id ?? null);
      if (target) {
        setActiveProjectId(target.projectId ?? null);
        setDiff(await studioApi.getThreadDiff(target.id));
      } else {
        setDiff(null);
      }
    } catch (error) {
      setActionError(error instanceof Error ? error.message : '工作台重启后同步失败');
    }
  };

  useEffect(() => {
    let alive = true;
    void (async () => {
      setBootError(null);
      try {
        const boot = await studioApi.bootstrap();
        if (!alive) return;
        setDevMode(boot.devMode);
        setJwsRoot(boot.jwsRoot);
        setPreviewToken(boot.previewToken ?? '');
        setDefaultModel(normalizeDeepSeekModel(boot.defaultModel));
        if (Array.isArray(boot.models)) setAvailableModels(boot.models);
        setProjects(boot.projects);
        setStudioProjects(boot.studioProjects ?? []);
        setTools(boot.tools);
        setHmrEvents(boot.hmr);

        if (boot.threads.length === 0) {
          const initialProject =
            boot.studioProjects?.[0] ??
            (await studioApi.createProject({ name: 'Jws 工作台', cwd: boot.jwsRoot }));
          const first = await studioApi.createThread({
            projectId: initialProject.id,
            cwd: initialProject.cwd,
            title: `${initialProject.name} · 自由会话`,
            mode: 'chat',
            model: normalizeDeepSeekModel(boot.defaultModel),
          });
          if (!alive) return;
          setStudioProjects(prev => (prev.some(p => p.id === initialProject.id) ? prev : [initialProject, ...prev]));
          setThreads([first]);
          setActiveProjectId(initialProject.id);
          setActiveThreadId(first.id);
        } else {
          setThreads(boot.threads);
          const remembered = localStorage.getItem('jws-active-thread');
          const preferred = boot.threads.find(t => t.id === remembered) ?? boot.threads.find(t => t.cwd === boot.jwsRoot) ?? boot.threads[0];
          setActiveThreadId(preferred.id);
          setActiveProjectId(preferred.projectId ?? boot.studioProjects?.[0]?.id ?? null);
        }
        if (alive) setBooted(true);
      } catch (error) {
        if (alive) setBootError(error instanceof Error ? error.message : '工作台连接失败');
      }

      void hubApi.assistantOverview().then(res => {
        if (alive && res.summary?.open !== undefined) setOpenMatters(res.summary.open);
      }).catch(() => {});
      void hubApi.cryptoStatus().then(res => {
        if (alive) setUnreadCrypto(res.alerts.filter(a => a.readAt === null).length);
      }).catch(() => {});
      void studioApi.legacyOverview().then(res => {
        if (alive) setVaultTotal(res.counts.notes + res.counts.sessions);
      }).catch(() => {});
    })();
    return () => { alive = false; };
  }, [bootAttempt]);

  // 有活动线程时走线程级 Diff 接口，后端会带上该线程的 Git 基线，
  // 从而把每个改动标注为“本轮可归属 / 任务前已有 / 归属未知”。
  const refreshDiff = (targetCwd = activeCwd, offset = 0, threadId = activeThread?.id ?? null) => {
    const req = threadId
      ? studioApi.getThreadDiff(threadId, { offset })
      : studioApi.getDiff(targetCwd, { offset });
    void req.then(res => {
      setDiff(prev => (targetCwd === activeCwd ? res : prev));
    }).catch(() => {});
  };

  // 逐文件按需拉取完整 Diff（含截断与二进制标识），用于逐文件核查。
  const loadDiffFile = (path: string): Promise<WorkspaceDiff | null> => {
    const threadId = activeThread?.id ?? null;
    const req = threadId
      ? studioApi.getThreadDiff(threadId, { path })
      : studioApi.getDiff(activeCwd, { path });
    return req.catch(() => null);
  };

  useEffect(() => {
    if (!booted) return;
    let alive = true;
    // 有活动线程时必须走线程级接口，否则 ownership 会退化为 unknown。
    const req = activeThread?.id
      ? studioApi.getThreadDiff(activeThread.id)
      : studioApi.getDiff(activeCwd);
    void req.then(res => {
      if (alive) setDiff(res);
    }).catch(() => {});
    return () => { alive = false; };
  }, [booted, activeCwd, activeThread?.id]);

  useEffect(() => {
    const source = new EventSource('/api/events');
    source.onopen = () => setEventsConnected(true);
    source.onerror = () => setEventsConnected(false);
    const pushHmr = (ev: HmrEvent) => {
      setHmrEvents(prev => [ev, ...prev.filter(x => x.id !== ev.id)].slice(0, 60));
      if (ev.kind === 'update' || ev.kind === 'full-reload' || ev.kind === 'file-change') {
        setHmrFlash(true);
        window.setTimeout(() => setHmrFlash(false), 1600);
      }
    };

    source.addEventListener('connected', event => {
      try {
        const data = JSON.parse((event as MessageEvent).data) as { hmr?: HmrEvent[] };
        if (Array.isArray(data.hmr)) setHmrEvents(data.hmr);
      } catch { /* ignore */ }
      // 首次连接的数据已由 bootstrap 拉全；之后的重连都意味着服务端进程换了一个实例。
      if (!eventsEverConnectedRef.current) {
        eventsEverConnectedRef.current = true;
        return;
      }
      void resyncAfterServerRestart();
    });

    source.addEventListener('project', event => {
      try {
        const incoming = JSON.parse((event as MessageEvent).data) as StudioProject;
        setStudioProjects(prev => {
          const exists = prev.some(p => p.id === incoming.id);
          const next = exists ? prev.map(p => (p.id === incoming.id ? incoming : p)) : [incoming, ...prev];
          return [...next].sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt);
        });
      } catch { /* ignore */ }
    });

    source.addEventListener('project_deleted', event => {
      try {
        const { id } = JSON.parse((event as MessageEvent).data) as { id: string };
        setStudioProjects(prev => prev.filter(p => p.id !== id));
      } catch { /* ignore */ }
    });

    source.addEventListener('thread', event => {
      try {
        const incoming = JSON.parse((event as MessageEvent).data) as PipelineThread;
        setThreads(prev => {
          const exists = prev.some(t => t.id === incoming.id);
          const next = exists ? prev.map(t => (t.id === incoming.id ? incoming : t)) : [incoming, ...prev];
          return [...next].sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt);
        });
      } catch { /* ignore */ }
    });

    source.addEventListener('thread_deleted', event => {
      try {
        const { id } = JSON.parse((event as MessageEvent).data) as { id: string };
        setThreads(prev => prev.filter(t => t.id !== id));
      } catch { /* ignore */ }
    });

    source.addEventListener('diff', event => {
      try {
        const incoming = JSON.parse((event as MessageEvent).data) as WorkspaceDiff;
        setDiff(prev => (!prev || incoming.cwd === prev.cwd ? incoming : prev));
      } catch { /* ignore */ }
      // 广播的 Diff 可能不带线程基线，这里按当前活动线程重新拉取带基线的结果。
      const threadId = activeThreadRef.current;
      if (threadId) {
        void studioApi.getThreadDiff(threadId).then(res => setDiff(res)).catch(() => {});
      }
    });

    source.addEventListener('hmr', event => {
      try {
        pushHmr(JSON.parse((event as MessageEvent).data) as HmrEvent);
      } catch { /* ignore */ }
    });

    source.addEventListener('workspace_file', event => {
      try {
        const incoming = JSON.parse((event as MessageEvent).data) as WorkspaceFileLiveEvent;
        setLiveFileEvent(incoming);
        setLiveFeed(prev => [incoming, ...prev].slice(0, 60));
      } catch { /* ignore */ }
    });

    return () => source.close();
  }, []);

  useEffect(() => {
    if (!import.meta.hot) return;
    const onBefore = (payload: { updates?: Array<{ path?: string }> }) => {
      const mods = (payload?.updates ?? []).map(u => u.path ?? '').filter(Boolean);
      const ev: HmrEvent = {
        id: `client-${Date.now()}`,
        kind: 'update',
        timestamp: Date.now(),
        summary: `浏览器正在热替换 (${mods.length || 1} 个模块)`,
        modules: mods,
      };
      setHmrEvents(prev => [ev, ...prev].slice(0, 60));
      setHmrFlash(true);
      window.setTimeout(() => setHmrFlash(false), 1800);
    };
    const onAfter = () => {
      const ev: HmrEvent = {
        id: `applied-${Date.now()}`,
        kind: 'update',
        timestamp: Date.now(),
        summary: '热更新生效：页面已无刷新应用新代码',
        modules: [],
      };
      setHmrEvents(prev => [ev, ...prev].slice(0, 60));
    };
    import.meta.hot.on('vite:beforeUpdate', onBefore);
    import.meta.hot.on('vite:afterUpdate', onAfter);
    return () => {
      import.meta.hot?.off('vite:beforeUpdate', onBefore);
      import.meta.hot?.off('vite:afterUpdate', onAfter);
    };
  }, []);

  const handleThreadUpdated = (updated: PipelineThread) => {
    setThreads(prev => {
      const exists = prev.some(t => t.id === updated.id);
      const next = exists ? prev.map(t => (t.id === updated.id ? updated : t)) : [updated, ...prev];
      return [...next].sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt);
    });
  };

  const handleCreateProject = async (input: {
    name: string;
    cwd?: string;
    folderName?: string;
    createEmptyDir?: boolean;
    description?: string;
    previewUrl?: string | null;
    initialPrompt?: string;
    initialMode?: 'chat' | 'autopilot';
  }) => {
    const project = await studioApi.createProject({
      name: input.name,
      ...(input.cwd ? { cwd: input.cwd } : {}),
      ...(input.folderName ? { folderName: input.folderName } : {}),
      ...(input.createEmptyDir ? { createEmptyDir: true } : {}),
      description: input.description,
      previewUrl: input.previewUrl,
    });
    const mode = input.initialMode ?? (input.initialPrompt ? 'autopilot' : 'chat');
    const session = await studioApi.createThread({
      projectId: project.id,
      cwd: project.cwd,
      title: mode === 'autopilot' ? `${project.name} · 自动拆解直播` : `${project.name} · 主会话`,
      mode,
      model: defaultModel,
    });
    setStudioProjects(prev => [project, ...prev.filter(p => p.id !== project.id)]);
    handleThreadUpdated(session);
    setActiveProjectId(project.id);
    setActiveThreadId(session.id);
    setSelectedArtifact(null);
    setView('workspace');

    if (input.initialPrompt) {
      setAutoDirector(true);
      setInspectorOpen(true);
      setInspectorTab('live');
      const started = await studioApi.sendMessage(session.id, {
        text: input.initialPrompt,
        mode: 'autopilot',
      });
      handleThreadUpdated(started);
    }
  };

  const handleCreateSession = async (opts: {
    projectId?: string;
    parentId?: string | null;
    cwd?: string;
    mode?: 'chat' | 'autopilot' | 'pipeline';
    title?: string;
    references?: ReferencedHubItem[];
  }) => {
    const created = await studioApi.createThread({
      projectId: opts.projectId,
      parentId: opts.parentId,
      cwd: opts.cwd ?? activeCwd,
      mode: opts.mode ?? 'chat',
      title: opts.title,
      model: defaultModel,
    });
    handleThreadUpdated(created);
    if (opts.references?.length) updateReferenceDraft(created.id, () => opts.references!);
    if (created.projectId) setActiveProjectId(created.projectId);
    setActiveThreadId(created.id);
    setSelectedArtifact(null);
    setView('workspace');
  };

  const handleCreateSubsession = async (parent: PipelineThread, seedPrompt?: string) => {
    const created = await studioApi.createThread({
      projectId: parent.projectId,
      parentId: parent.id,
      cwd: parent.cwd,
      mode: 'chat',
      model: parent.model || defaultModel,
    });
    handleThreadUpdated(created);
    setActiveThreadId(created.id);
    setSelectedArtifact(null);
    if (seedPrompt) {
      const started = await studioApi.sendMessage(created.id, {
        text: seedPrompt,
        mode: 'chat',
        model: parent.model,
      });
      handleThreadUpdated(started);
    }
  };

  const handleOpenDisplayTab = (tab: InspectorTab, artifactName?: string) => {
    if (artifactName) setSelectedArtifact(artifactName);
    else if (tab === 'docs' && activeThread?.artifacts.length) setSelectedArtifact(activeThread.artifacts.at(-1)!.name);
    setInspectorTab(tab);
    setInspectorOpen(true);
    if (window.innerWidth <= 1100) setSidebarOpen(false);
  };

  const toggleInspector = () => {
    if (!inspectorOpen) {
      const artifact = activeThread?.artifacts.at(-1);
      if (artifact) { setSelectedArtifact(artifact.name); setInspectorTab('docs'); }
      else if (previewAvailable) setInspectorTab('demo');
      else setInspectorTab('code');
    }
    const next = !inspectorOpen;
    setInspectorOpen(next);
    // 只有用户主动开关才写入偏好，避免窄屏首次加载把默认值固化成“关闭”。
    localStorage.setItem('jws-inspector-open', next ? '1' : '0');
    if (window.innerWidth <= 1100) setSidebarOpen(false);
  };

  const closeInspector = () => {
    setInspectorOpen(false);
    localStorage.setItem('jws-inspector-open', '0');
  };

  const toggleSidebar = () => {
    setSidebarOpen(open => !open);
    if (window.innerWidth <= 1100) setInspectorOpen(false);
  };

  const toggleNavCollapsed = () => setNavCollapsed(prev => !prev);

  const handleCiteToThread = (item: ReferencedHubItem) => {
    if (activeThread) updateReferenceDraft(activeThread.id, prev => prev.some(r => r.id === item.id) ? prev : [...prev, item]);
    setView('workspace');
  };

  const latestHmr = hmrEvents[0];
  const allReady = tools.length > 0 && tools.every(t => t.available);
  const liveStages = (commanderThread?.stages ?? []).map(stage => ({ ...stage, status: stagePresentationStatus(stage, commanderThread?.status ?? 'idle') }));
  const liveCompletedCount = liveStages.filter(s => s.status === 'completed').length;
  const liveActiveStage = liveStages.find(s => s.status === 'running') ?? null;

  const toggleLiveBroadcast = () => {
    setLiveBroadcast(prev => {
      const next = !prev;
      if (next) {
        setView('workspace');
        setSidebarOpen(false);
        setInspectorOpen(true);
        setWideDisplay(true);
        setInspectorTab('live');
        setAutoDirector(true);
      } else {
        setSidebarOpen(true);
        setWideDisplay(false);
      }
      return next;
    });
  };

  return (
    <div className={`studio-frame${liveBroadcast ? ' live-mode' : ''}`}>
      <header className="studio-titlebar">
        <div className="tb-left">
          <button type="button" className="tb-icon-btn nav-toggle-btn" onClick={toggleNavCollapsed} aria-pressed={navCollapsed} aria-controls="app-navigation" title={navCollapsed ? '展开完整导航栏（Ctrl+Shift+B）' : '收起为图标条（Ctrl+Shift+B）'} aria-label={navCollapsed ? '展开完整导航栏' : '收起为图标条'}><WorkbenchIcon name="panel" size={16} /></button>
          <span className="tb-brand"><span className="tb-logo-dot">J</span><span>Jws Studio</span></span>
          <span className="tb-divider" />
          {view === 'workspace' && <button type="button" className="tb-project-toggle" onClick={toggleSidebar} aria-expanded={sidebarOpen} aria-controls="project-session-sidebar" title={sidebarOpen ? '收起项目与会话列表' : '展开项目与会话列表'}><WorkbenchIcon name="menu" size={16} /></button>}
          <span className="tb-location">{VIEW_LABELS[view]}</span>
          {view === 'workspace' && activeProject && <span className="tb-context">/ {activeProject.name}</span>}
        </div>
        <div className="tb-right">
          <button type="button" className="btn-outline" aria-pressed={liveBroadcast} onClick={toggleLiveBroadcast}>{liveBroadcast ? '退出直播' : '直播模式'}</button>
          <span className="connection-status" role="status" title={bootError ?? (eventsConnected ? '工作区状态实时同步' : '正在连接工作区事件服务')}><span className={'dot ' + (bootError ? 'err' : !booted ? 'busy' : eventsConnected ? 'ok' : 'warn')} />{bootError ? '连接失败' : !booted ? '连接中' : eventsConnected ? '已连接' : '重连中'}</span>
          <button type="button" className="tb-icon-btn" onClick={() => setTheme(t => t === 'light' ? 'dark' : 'light')} aria-label={theme === 'light' ? '切换深色主题' : '切换浅色主题'} title={theme === 'light' ? '切换深色主题' : '切换浅色主题'}><WorkbenchIcon name={theme === 'light' ? 'moon' : 'sun'} size={17} /></button>
          <details className="workspace-menu" ref={moreMenuRef}>
            <summary className="tb-icon-btn" aria-label="更多工作台操作" title="更多操作"><WorkbenchIcon name="more" /></summary>
            <div className="workspace-menu-items">
              <button type="button" onClick={() => { toggleLiveBroadcast(); if (moreMenuRef.current) moreMenuRef.current.open = false; }}>{liveBroadcast ? '退出直播模式' : '进入直播模式'}</button>
              <button type="button" onClick={() => { setView('workspace'); handleOpenDisplayTab('hmr'); if (moreMenuRef.current) moreMenuRef.current.open = false; }}>开发日志<span className={hmrFlash ? 'menu-live-note flash' : 'menu-live-note'}>{devMode ? '热更新' : '静态模式'}</span></button>
              <div className="menu-footnote">{latestHmr?.summary ?? (allReady ? '协作工具已就绪' : '工具状态可在设置中查看')}</div>
            </div>
          </details>
        </div>
      </header>

      {bootError && <div className="workspace-connection-error" role="alert"><span>无法连接工作台：{bootError}</span><button type="button" className="btn-outline" onClick={() => setBootAttempt(n => n + 1)}>重新连接</button></div>}
      {actionError && <div className="workspace-connection-error" role="alert"><span>{actionError}</span><button type="button" className="tb-icon-btn" aria-label="关闭提示" onClick={() => setActionError(null)}><WorkbenchIcon name="close" size={16} /></button></div>}

      {liveBroadcast && (
        <div className="live-hud-bar">
          <span className="live-badge">LIVE</span>
          <button type="button" className="btn-outline" onClick={() => setLiveInteractionOpen(open => !open)}>弹幕互动</button>
          <span><b>大任务：</b>{activeProject?.name ?? '未选择'}</span>
          {commanderThread && commanderThread.mode !== 'chat' && (
            <span className="loop-pill">
              自循环 R{commanderThread.round}
              {commanderThread.status === 'running'
                ? ' · 推进中'
                : commanderThread.reviewDecision === 'PASS'
                  ? ' · 已通过'
                  : commanderThread.status === 'waiting_human'
                    ? ' · 待确认'
                    : ''}
            </span>
          )}
          {liveStages.length > 0 && (
            <span>
              <b>阶段：</b>{liveCompletedCount}/{liveStages.length}
              {liveActiveStage ? ` · ${liveActiveStage.actor}「${liveActiveStage.title}」` : ''}
            </span>
          )}
          <span className="mono" style={{ marginLeft: 'auto', fontSize: 11.5, color: 'var(--muted)' }}>
            {liveFileEvent && liveFileEvent.cwd.toLowerCase() === activeCwd.toLowerCase()
              ? `最新落盘：${liveFileEvent.path}`
              : '隐私视图已保护（已隐藏收集箱与资料库）'}
          </span>
          <button
            type="button"
            className="btn-outline"
            style={{ height: 22, padding: '0 8px', fontSize: 11 }}
            onClick={() => setView(v => (v === 'brain' ? 'workspace' : 'brain'))}
            title="在研发演播台与 RSI 自动化迭代中枢（知识大脑 + 在线微调）之间快速切换"
          >
            {view === 'brain' ? '回到演播台' : 'RSI 迭代中枢'}
          </button>
        </div>
      )}

      {liveBroadcast && <LiveInteractionPanel open={liveInteractionOpen} threadId={activeThreadId} onClose={() => setLiveInteractionOpen(false)} onAdopt={item => { handleCiteToThread(item); setLiveInteractionOpen(false); }} />}

      <div className={`studio-body view-${view}${navCollapsed ? ' nav-collapsed' : ''}`} data-view={view}>
        <AppNavigation view={view} onChange={setView} liveBroadcast={liveBroadcast} openMatters={openMatters} unreadCrypto={unreadCrypto} vaultTotal={vaultTotal} collapsed={navCollapsed} onToggleCollapse={toggleNavCollapsed} />

        {view === 'workspace' && (
          <>
            {sidebarOpen && <button type="button" className="sidebar-backdrop" aria-label="关闭项目列表" onClick={() => setSidebarOpen(false)} />}
            {sidebarOpen && (
              <ProjectSessionSidebar
                studioProjects={studioProjects}
                workspaceRepos={projects}
                threads={threads}
                activeProjectId={activeProject?.id ?? null}
                activeThreadId={activeThread?.id ?? null}
                jwsRoot={jwsRoot}
                onSelectThread={t => {
                  setActiveThreadId(t.id);
                  if (window.innerWidth <= 900) setSidebarOpen(false);
                  if (t.projectId) setActiveProjectId(t.projectId);
                  setSelectedArtifact(null);
                }}
                onCreateProject={handleCreateProject}
                onTogglePinProject={async p => {
                  const updated = await studioApi.updateProject(p.id, { pinned: !p.pinned });
                  setStudioProjects(prev => prev.map(x => (x.id === updated.id ? updated : x)));
                }}
                onDeleteProject={async p => {
                  await studioApi.deleteProject(p.id);
                  setStudioProjects(prev => prev.filter(x => x.id !== p.id));
                  setThreads(prev => prev.filter(t => t.projectId !== p.id));
                }}
                onCreateSession={handleCreateSession}
                onTogglePinThread={async t => {
                  const updated = await studioApi.updateThread(t.id, { pinned: !t.pinned });
                  handleThreadUpdated(updated);
                }}
                onDeleteThread={async t => {
                  await studioApi.deleteThread(t.id);
                  setThreads(prev => prev.filter(x => x.id !== t.id && x.parentId !== t.id));
                }}
              />
            )}

            <div className="workspace-unified">
              <div className="workspace-mode-bar">
                <div className="workspace-mode-tabs" role="tablist" aria-label="工作区视图切换">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={workspacePane === 'chat'}
                    className={`workspace-mode-tab${workspacePane === 'chat' ? ' active' : ''}`}
                    onClick={() => setWorkspacePane('chat')}
                  >
                    会话
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={workspacePane === 'flow'}
                    className={`workspace-mode-tab${workspacePane === 'flow' ? ' active' : ''}`}
                    onClick={() => setWorkspacePane('flow')}
                  >
                    流程指挥
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={workspacePane === 'split'}
                    className={`workspace-mode-tab${workspacePane === 'split' ? ' active' : ''}`}
                    onClick={() => setWorkspacePane('split')}
                  >
                    分屏同看
                  </button>
                </div>

                <div className="workspace-mode-status">
                  <strong>{activeProjectLabel}</strong>
                  <small className="mono">{activeCwd}</small>
                  {directorSummary && directorSummary.pendingGates > 0 && (
                    <button
                      type="button"
                      className="workspace-gate-pill"
                      onClick={() => setWorkspacePane(p => (p === 'chat' ? 'split' : p))}
                    >
                      {directorSummary.pendingGates} 项待确认
                    </button>
                  )}
                  {directorSummary?.status && (
                    <span className={`director-badge ${directorSummary.status}`}>
                      {directorSummary.status === 'running'
                        ? '流程自动执行中'
                        : directorSummary.status === 'awaiting_user'
                          ? '待最终验收'
                          : directorSummary.status === 'accepted'
                            ? '已验收'
                            : directorSummary.status === 'merged'
                              ? '已合入交付'
                              : directorSummary.status === 'interrupted'
                              ? '已急停保留现场'
                              : directorSummary.status === 'needs_intervention'
                                ? '待人工介入'
                                : directorSummary.status}
                    </span>
                  )}
                </div>
              </div>

              <div className={`workspace-unified-body${workspacePane === 'split' ? ' is-split' : ''}`}>
                {workspacePane !== 'flow' && (
                  <div className="workspace-pane-chat">
                    <ThreadWorkspace
                      project={activeProject}
                      thread={activeThread}
                      parentThread={parentThread}
                      ancestors={ancestorChain.chain}
                      ancestorsOmitted={ancestorChain.omitted}
                      pendingRefs={pendingRefs}
                      inspectorOpen={inspectorOpen}
                      previewAvailable={previewAvailable}
                      liveBroadcast={liveBroadcast}
                      onClearRef={id => { if (activeThread) updateReferenceDraft(activeThread.id, prev => prev.filter(r => r.id !== id)); }}
                      onToggleInspector={toggleInspector}
                      onOpenDisplayTab={handleOpenDisplayTab}
                      onThreadUpdated={handleThreadUpdated}
                      onSelectThread={id => {
                        setActiveThreadId(id);
                        setSelectedArtifact(null);
                      }}
                      onCreateSubsession={handleCreateSubsession}
                      defaultModel={defaultModel}
                      availableModels={availableModels}
                    />
                  </div>
                )}

                {workspacePane !== 'chat' && (
                  <div className="workspace-pane-flow">
                    <DirectorView
                      key={activeCwd.replace(/\\/g, '/').replace(/\/+$/u, '').toLowerCase()}
                      projectName={activeProjectLabel}
                      projectCwd={activeCwd}
                      latestSessionPrompt={latestUserPrompt}
                      compact={workspacePane === 'split'}
                      onSummaryChange={setDirectorSummary}
                    />
                  </div>
                )}
              </div>
            </div>

            {inspectorOpen && <button type="button" className="inspector-backdrop" aria-label="关闭成果面板" onClick={closeInspector} />}
            {inspectorOpen && (
              <DiffInspector
                onClose={closeInspector}
                project={activeProject}
                activeThread={activeThread}
                commanderThread={commanderThread}
                threadId={activeThread?.id ?? null}
                cwd={activeCwd}
                previewToken={previewToken}
                diff={diff}
                artifacts={activeThread?.artifacts ?? []}
                hmrEvents={hmrEvents}
                liveFileEvent={liveFileEvent}
                liveFeed={liveFeed}
                autoDirector={autoDirector}
                activeTab={inspectorTab}
                selectedArtifact={selectedArtifact}
                wideDisplay={wideDisplay}
                onToggleAutoDirector={() => setAutoDirector(v => !v)}
                onToggleWideDisplay={() => setWideDisplay(v => !v)}
                onTabChange={setInspectorTab}
                onSelectArtifact={setSelectedArtifact}
                onSelectThread={id => {
                  setActiveThreadId(id);
                  setSelectedArtifact(null);
                }}
                onRefreshDiff={() => refreshDiff(activeCwd, 0, activeThread?.id ?? null)}
                onPageDiff={offset => refreshDiff(activeCwd, offset, activeThread?.id ?? null)}
                onLoadDiffFile={loadDiffFile}
                onSaveProjectPreview={async patch => {
                  if (!activeProject) return;
                  const updated = await studioApi.updateProject(activeProject.id, patch);
                  setStudioProjects(prev => prev.map(p => (p.id === updated.id ? updated : p)));
                }}
                onCiteToThread={handleCiteToThread}
              />
            )}
          </>
        )}

        {view === 'projects' && <ProjectManagerView
          workspaceRepos={projects}
          onAddProject={async repo => {
            const project = await studioApi.createProject({ name: repo.name, cwd: repo.path });
            setStudioProjects(previous => [...previous.filter(item => item.id !== project.id), project]);
            return project;
          }}
          onOpenThread={id => { setActiveThreadId(id); setSelectedArtifact(null); setView('workspace'); }}
          onThreadReady={thread => { handleThreadUpdated(thread); if (thread.projectId) setActiveProjectId(thread.projectId); }}
          onOpenProject={async id => {
            const existing = threads.find(thread => thread.projectId === id);
            if (existing) { setActiveThreadId(existing.id); setActiveProjectId(id); setSelectedArtifact(null); setView('workspace'); }
            else { const project = studioProjects.find(project => project.id === id); await handleCreateSession({ projectId: id, cwd: project?.cwd, mode: 'chat' }); }
          }}
          onHandoff={async (project, run, task) => {
            const item = await studioApi.workItemFromPlan(run.id, task.id);
            const handoff = await studioApi.prepareProjectWorkItem(item.id, item.revision);
            handleThreadUpdated(handoff.thread); setActiveProjectId(project.id); setActiveThreadId(handoff.thread.id); setSelectedArtifact(null); setView('workspace');
          }}
        />}

        {view === 'brain' && <BrainControlView />}

        {view === 'assets' && (
          <AssetHubView
            onOpenProjectWorkspace={(cwd, name) => {
              const existing = threads.find(t => t.cwd === cwd);
              if (existing) {
                setActiveThreadId(existing.id);
                setActiveProjectId(existing.projectId ?? null);
                setView('workspace');
              } else {
                void handleCreateSession({ cwd, title: `${name} · 自由会话`, mode: 'chat' });
                setView('workspace');
              }
            }}
          />
        )}

        {view === 'crypto' && (
          <CryptoView
            onUnreadCountChange={setUnreadCrypto}
            onCiteToThread={handleCiteToThread}
          />
        )}

        {view === 'knowledge' && <KnowledgeGraphView />}
        {view === 'inbox' && <InboxView onCiteToThread={handleCiteToThread} onDispatchPipeline={item => {
          void handleCreateSession({ projectId: activeProject?.id, cwd: activeCwd, mode: 'pipeline', title: `处理资料：${item.title}`, references: [item] }).catch(error => setActionError(error instanceof Error ? error.message : '创建研发会话失败'));
        }} />}

        {view === 'matters' && <MattersView onOpenCountChange={setOpenMatters} />}
        {view === 'work' && (
          <WorkView
            activeCwd={activeCwd}
            activeProjectId={activeProject?.id ?? null}
            studioThreads={threads}
            onOpenStudioThread={threadId => {
              setActiveThreadId(threadId);
              setSelectedArtifact(null);
              setView('workspace');
              setInspectorOpen(true);
              setInspectorTab('live');
            }}
            onStartBlankLive={async prompt => {
              const folder = `live-demo-${Date.now().toString(36).slice(-4)}`;
              const created = await studioApi.createProject({
                folderName: folder,
                createEmptyDir: true,
                name: `直播演示 ${folder}`,
              });
              setStudioProjects(prev => [created, ...prev]);
              setActiveProjectId(created.id);
              const session = await studioApi.createThread({
                projectId: created.id,
                cwd: created.cwd,
                title: '空白画布直播自动推进',
                mode: 'autopilot',
                model: defaultModel,
              });
              setThreads(prev => [session, ...prev]);
              setActiveThreadId(session.id);
              setView('workspace');
              setLiveBroadcast(true);
              setSidebarOpen(false);
              setInspectorOpen(true);
              setWideDisplay(true);
              setInspectorTab('live');
              setAutoDirector(true);
              const started = await studioApi.sendMessage(session.id, { text: prompt, mode: 'autopilot' });
              handleThreadUpdated(started);
            }}
          />
        )}
        {view === 'vault' && (
          <LegacyVaultView
            onOpenProjectThread={cwd => {
              void handleCreateSession({ cwd, mode: 'chat' });
            }}
            onCiteToThread={handleCiteToThread}
          />
        )}
        {view === 'voice' && <VoiceLiveAddonView />}
        {view === 'mobile' && <MobileView />}
        {view === 'settings' && (
          <SettingsView
            tools={tools}
            theme={theme}
            devMode={devMode}
            onToggleTheme={() => setTheme(t => (t === 'light' ? 'dark' : 'light'))}
          />
        )}
      </div>
    </div>
  );
}
