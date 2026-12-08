import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import { studioApi } from '../api';
import type {
  AttachedDocument,
  PipelineThread,
  ReferencedHubItem,
  StageRecord,
  StudioProject,
  ThreadMessage,
  ThreadMode,
} from '../types';
import type { InspectorTab } from './DiffInspector';
import { MarkdownView } from './MarkdownView';
import { ExecutionDetails } from './ExecutionDetails';
import { AgentInteractionPanel, QuestionForm } from './AgentInteractionPanel';
import '../styles/plugins.css';
import '../styles/spine.css';
import { WorkbenchIcon } from './AppNavigation';
import { stagePresentationStatus, threadPresentation } from '../threadPresentation';
import { MAX_INHERITED_ANCESTOR_DEPTH } from '../threadInheritance';
import { DEEPSEEK_MODELS, DEEPSEEK_MODEL_LABELS, DEFAULT_DEEPSEEK_MODEL, normalizeDeepSeekModel, resolveDeepSeekModel, type DeepSeekModelId } from '../../../shared/models.ts';

interface Props {
  project: StudioProject | null;
  thread: PipelineThread | null;
  parentThread: PipelineThread | null;
  /** 完整祖先链（由远到近，含直接父级），用于展示上游记忆承接层级。 */
  ancestors?: PipelineThread[];
  /** 超出单次继承深度上限、未被继承的更早层数。 */
  ancestorsOmitted?: number;
  pendingRefs: ReferencedHubItem[];
  inspectorOpen: boolean;
  previewAvailable: boolean | null;
  liveBroadcast?: boolean;
  onClearRef: (id: string) => void;
  onToggleInspector: () => void;
  onOpenDisplayTab: (tab: InspectorTab, artifactName?: string) => void;
  onThreadUpdated: (thread: PipelineThread) => void;
  onSelectThread: (threadId: string) => void;
  onCreateSubsession: (parent: PipelineThread, seedPrompt?: string) => Promise<void>;
  /** 服务端下发的默认模型，用于新建线程与下拉框兜底。 */
  defaultModel?: string;
  /** 服务端下发的可选模型列表；缺省时回落到内置常量。 */
  availableModels?: string[];
}

/** 模型说明文案。列表本身由后端 bootstrap 下发，这里只负责展示细节。 */
const MODEL_HINTS: Record<string, string> = {
  'deepseek-flash': 'Flash · 支持文本、图片和工具调用',
  'deepseek-v4-pro': 'Pro · 支持文本和工具调用',
};

const MODE_LABELS: Record<ThreadMode, string> = {
  chat: '自由会话 · DeepSeek 直连对话、资料整理与工作区协助',
  autopilot: '自动拆解直播 · 派发一句话任务 → AI 自动拆解子树 → 右侧从无到有演示',
  pipeline: '研发流水线 · Codex 读与计划 → DeepSeek 开发 → Antigravity 验收',
  major: '重大双验收 · 增加 Codex 第二道独立复核',
};

const QUICK_AUTOPILOT_STARTERS = [
  { label: '从零建极简计算器', prompt: '从零设计并实现一个极简现代计算器 Web 应用（支持历史算式记录、键盘输入、深浅色切换，零外部依赖可在右侧直接预览）。' },
  { label: '从零建番茄钟工作台', prompt: '从零设计并实现一个支持自定义工作/休息倒计时、任务清单与完成统计的可交互番茄钟网页应用。' },
  { label: '从零建互动产品落地页', prompt: '从零设计并构建一个高质感 SaaS 产品展示着陆页，包含交互式定价切换、功能卡片与动态数据演示区。' },
];

const QUICK_CHAT_STARTERS = [
  { label: '梳理项目结构', prompt: '请先扫描并梳理这个大项目当前的核心目录结构、关键模块与近期关注重点。' },
  { label: '归纳文档重点', prompt: '请检索工作区中的主要 Markdown 文档与说明，帮我提炼关键设计、结论与待确认问题。' },
  { label: '生成产品演示原型', prompt: '请帮我设计一个可交互的 HTML 产品演示页面原型保存到工作区，我可以在右侧「产品演示」面板直接查看效果。' },
];

function actorClass(actor?: string): string {
  if (actor === 'Codex') return 'actor-chip codex';
  if (actor === 'Antigravity') return 'actor-chip agy';
  if (actor === 'Trae') return 'actor-chip trae';
  return 'actor-chip dsh';
}

function stageDot(stage: StageRecord): string {
  if (stage.status === 'running') return 'dot busy';
  if (stage.status === 'completed') return 'dot ok';
  if (stage.status === 'failed') return 'dot err';
  return 'dot';
}

function formatDuration(startedAt: number | null, finishedAt: number | null, nowTick: number): string {
  if (!startedAt) return '';
  const end = finishedAt ?? nowTick;
  const secs = Math.max(0, Math.floor((end - startedAt) / 1000));
  const m = Math.floor(secs / 60);
  const s = secs % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function buildLiveSummary(text: string): string {
  const cleaned = text
    .replace(/```[\s\S]*?```/gu, ' [代码块] ')
    .replace(/^#+\s*/gmu, '')
    .replace(/\*\*([^*]+)\*\*/gu, '$1')
    .replace(/\s+/gu, ' ')
    .trim();
  return cleaned.length > 180 ? `${cleaned.slice(0, 180)}…` : cleaned;
}

export function ThreadWorkspace({
  project,
  thread,
  parentThread,
  ancestors = [],
  ancestorsOmitted = 0,
  pendingRefs,
  inspectorOpen,
  previewAvailable,
  liveBroadcast = false,
  onClearRef,
  onToggleInspector,
  onOpenDisplayTab,
  onThreadUpdated,
  onSelectThread,
  onCreateSubsession,
  defaultModel = DEFAULT_DEEPSEEK_MODEL,
  availableModels,
}: Props) {
  // 后端下发的列表优先；去重并过滤空值，避免脏数据渲染出空选项。
  const modelOptions = useMemo(() => {
    const source = availableModels && availableModels.length > 0 ? availableModels : DEEPSEEK_MODELS;
    const models = source.map(resolveDeepSeekModel).filter((model): model is DeepSeekModelId => model !== undefined);
    return models.length ? Array.from(new Set(models)) : [...DEEPSEEK_MODELS];
  }, [availableModels]);
  const [text, setText] = useState('');
  const [attachedDoc, setAttachedDoc] = useState<AttachedDocument | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [resuming, setResuming] = useState(false);
  const [summarizingParent, setSummarizingParent] = useState(false);
  const [ancestorsOpen, setAncestorsOpen] = useState(false);
  const [openAncestorId, setOpenAncestorId] = useState<string | null>(null);
  const [reworkNote, setReworkNote] = useState('');
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState('');
  const [nowTick, setNowTick] = useState(() => Date.now());
  const [expandedMsgIds, setExpandedMsgIds] = useState<Record<string, boolean>>({});
  const [dragActive, setDragActive] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const liveLogsRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setEditingTitle(false);
    setOpenAncestorId(null);
  }, [thread?.id]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const question = thread?.question?.status === 'pending' ? el.querySelector<HTMLElement>('.agent-question') : null;
    if (question) el.scrollTop += question.getBoundingClientRect().top - el.getBoundingClientRect().top - 12;
    else el.scrollTop = el.scrollHeight;
  }, [thread?.id, thread?.messages.length, thread?.question?.id, thread?.question?.status, thread?.stages.map(s => s.status + (s.liveText ?? '')).join('|')]);

  const hasRunningStage = thread?.status === 'running' && thread.stages.some(s => s.status === 'running');
  useEffect(() => {
    if (!hasRunningStage) return;
    setNowTick(Date.now());
    const timer = window.setInterval(() => setNowTick(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [hasRunningStage]);

  const runningStageLogCount = thread?.stages.find(s => s.status === 'running')?.liveLogs?.length ?? 0;
  useEffect(() => {
    const el = liveLogsRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [runningStageLogCount]);

  const ancestorStats = useMemo(() => {
    // 由近到远排列：直接父级在最上，逐层往下表示更远的祖先。
    const list = [...ancestors].reverse().map((ancestor, index) => {
      const usableCount = ancestor.messages.filter(m => m.kind !== 'error' && m.text.trim().length > 0).length;
      const summarized = Boolean(ancestor.contextSummary);
      const fresh = Boolean(ancestor.contextSummary && ancestor.contextSummary.messageCount === usableCount && usableCount > 0);
      return { ancestor, layer: index + 1, usableCount, summarized, fresh };
    });
    return {
      list,
      summarizedCount: list.filter(item => item.summarized).length,
      totalMessages: list.reduce((sum, item) => sum + item.usableCount, 0),
    };
  }, [ancestors]);

  if (!thread) {
    return (
      <section className="chat-column">
        <div className="empty-hero">
          <h3>开始一段会话</h3>
          <p>从「项目」选择已有会话，或新建会话开始处理任务。</p>
        </div>
      </section>
    );
  }

  const isRunning = thread.status === 'running';
  const runningStage = isRunning ? thread.stages.find(s => s.status === 'running') : undefined;
  const presentation = threadPresentation(thread);
  const canResume = ['waiting_human', 'needs_rework', 'failed', 'cancelled'].includes(thread.status);

  const handleResume = async () => {
    if (resuming) return;
    setResuming(true);
    setErrorMsg(null);
    try {
      const resumed = await studioApi.resumeThread(thread.id, reworkNote.trim(), 2);
      setReworkNote('');
      onThreadUpdated(resumed);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '恢复执行失败');
    } finally {
      setResuming(false);
    }
  };
  const parentUsableCount = parentThread
    ? parentThread.messages.filter(m => m.kind !== 'error' && m.text.trim().length > 0).length
    : 0;
  const parentSummaryFresh = Boolean(
    parentThread?.contextSummary &&
    parentThread.contextSummary.messageCount === parentUsableCount &&
    parentUsableCount > 0,
  );

  const openAncestorSummary = openAncestorId ? ancestors.find(a => a.id === openAncestorId) ?? null : null;

  const handleSummarizeParent = async () => {
    if (!parentThread || summarizingParent || parentThread.status === 'running') return;
    setSummarizingParent(true);
    setErrorMsg(null);
    try {
      const updatedParent = await studioApi.summarizeThread(parentThread.id, true);
      onThreadUpdated(updatedParent);
      setOpenAncestorId(updatedParent.id);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '总结母对话失败');
    } finally {
      setSummarizingParent(false);
    }
  };

  const handleSend = async () => {
    const trimmed = text.trim();
    if (!trimmed || busy || isRunning) return;
    setBusy(true);
    setErrorMsg(null);
    try {
      const updated = await studioApi.sendMessage(thread.id, {
        text: trimmed,
        mode: thread.mode,
        model: normalizeDeepSeekModel(thread.model, defaultModel),
        ...(attachedDoc ? { document: attachedDoc } : {}),
        ...(pendingRefs.length > 0 ? { references: pendingRefs } : {}),
      });
      setText('');
      setAttachedDoc(null);
      pendingRefs.forEach(r => onClearRef(r.id));
      onThreadUpdated(updated);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '发送失败');
    } finally {
      setBusy(false);
    }
  };

  const handleSaveTitle = async () => {
    const next = titleDraft.trim();
    setEditingTitle(false);
    if (!next || next === thread.title) return;
    try {
      const updated = await studioApi.updateThread(thread.id, { title: next });
      onThreadUpdated(updated);
    } catch { /* ignore */ }
  };

  const handleFileUpload = async (file: File | undefined) => {
    if (!file) return;
    setErrorMsg(null);
    try {
      const parsed = await studioApi.uploadDocument(file);
      setAttachedDoc(parsed);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '文档读取失败');
    }
  };

  /** 粘贴/拖拽进来的图片没有文件名，按 MIME 补一个可识别的扩展名，否则后端扩展名白名单会拒。 */
  const normalizePastedFile = (file: File): File => {
    if (file.name && /\.[A-Za-z0-9]+$/u.test(file.name)) return file;
    const extByMime: Record<string, string> = {
      'image/png': 'png',
      'image/jpeg': 'jpg',
      'image/webp': 'webp',
      'image/gif': 'gif',
    };
    const ext = extByMime[file.type];
    if (!ext) return file;
    return new File([file], `粘贴图片-${Date.now()}.${ext}`, { type: file.type });
  };

  /** 从剪贴板或拖拽事件里挑出第一个可上传的文件。 */
  const pickFile = (list: FileList | null | undefined): File | undefined => {
    if (!list || list.length === 0) return undefined;
    return normalizePastedFile(list[0]!);
  };

  const handlePaste = (event: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const file = pickFile(event.clipboardData?.files);
    if (!file) return;
    event.preventDefault();
    void handleFileUpload(file);
  };

  const handleDrop = (event: React.DragEvent<HTMLDivElement>) => {
    const file = pickFile(event.dataTransfer?.files);
    setDragActive(false);
    if (!file) return;
    event.preventDefault();
    void handleFileUpload(file);
  };

  const handleRework = async () => {
    if (resuming) return;
    setResuming(true);
    setErrorMsg(null);
    try {
      const updated = await studioApi.reworkThread(thread.id, reworkNote);
      setReworkNote('');
      onThreadUpdated(updated);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '发起返工失败');
    } finally {
      setResuming(false);
    }
  };

  const handlePush = async () => {
    setErrorMsg(null);
    try {
      const updated = await studioApi.pushThread(thread.id);
      onThreadUpdated(updated);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Git 提交推送失败');
    }
  };

  const handleForkFromMessage = (msg: ThreadMessage) => {
    const snippet = msg.text.replace(/\s+/gu, ' ').slice(0, 140);
    void onCreateSubsession(thread, `承接父会话「${thread.title}」的这段内容继续展开：\n${snippet}`);
  };

  return (
    <section className="chat-column" aria-label="会话与协作主区">
      {/* 会话脊：身份（祖先链 + 标题）+ 状态 + 唯一主动作 + 收纳菜单，共 48px */}
      <header className="spine">
        <span className="spine-chain">
          <span className="crumb" title={project?.name ?? thread.projectName}>{project?.name ?? thread.projectName}</span>
          {ancestorStats.list
            .slice()
            .reverse()
            .map(item => (
              <span className="crumb-wrap" key={item.ancestor.id}>
                <span className="sep">›</span>
                <button
                  type="button"
                  className="crumb"
                  title={`回到上层会话：${item.ancestor.title}`}
                  onClick={() => onSelectThread(item.ancestor.id)}
                >
                  {item.ancestor.title}
                </button>
              </span>
            ))}
          <span className="sep">›</span>
        </span>

        {editingTitle ? (
          <input
            className="spine-title-input"
            value={titleDraft}
            autoFocus
            onChange={e => setTitleDraft(e.target.value)}
            onBlur={() => void handleSaveTitle()}
            onKeyDown={e => {
              if (e.key === 'Enter') void handleSaveTitle();
              if (e.key === 'Escape') setEditingTitle(false);
            }}
          />
        ) : (
          <h2
            className="spine-title"
            onDoubleClick={() => {
              setTitleDraft(thread.title);
              setEditingTitle(true);
            }}
            title="双击可重命名会话"
          >
            {thread.title}
          </h2>
        )}

        <span className="spine-gap" />

        {thread.round > 0 && thread.mode !== 'chat' && <span className="spine-round">第 {thread.round} 轮</span>}

        <span className="spine-state">
          <span className={`dot ${isRunning ? 'busy' : presentation.tone === 'error' ? 'err' : presentation.tone === 'completed' ? 'ok' : canResume ? 'warn' : ''}`} />
          <span className="label">{presentation.label}</span>
          {isRunning && runningStage?.startedAt && <span className="spine-timer mono">{formatDuration(runningStage.startedAt, null, nowTick)}</span>}
        </span>

        {canResume && (
          <button
            type="button"
            className="spine-primary"
            disabled={resuming}
            onClick={() => { void (thread.status === 'needs_rework' ? handleRework() : handleResume()); }}
          >
            {resuming ? '正在启动…' : thread.status === 'needs_rework' ? '按意见返工' : thread.status === 'waiting_human' ? '确认并继续' : '继续执行'}
          </button>
        )}

        <details className="spine-menu">
          <summary title="更多会话操作" aria-label="更多会话操作"><WorkbenchIcon name="more" size={16} /></summary>
          <div className="spine-menu-body">
            <div className="spine-menu-section">
              <span className="spine-menu-label">当前状态</span>
              <p className="spine-menu-desc">{presentation.description}</p>
            </div>

            {canResume && (
              <div className="spine-menu-section">
                <span className="spine-menu-label">补充说明（可选，随继续一起发出）</span>
                <textarea
                  className="textarea-box"
                  rows={2}
                  aria-label="继续执行的补充说明"
                  placeholder="补充指导意见后再点脊上的继续"
                  value={reworkNote}
                  onChange={e => setReworkNote(e.target.value)}
                />
              </div>
            )}

            <div className="spine-menu-divider" />

            <div className="spine-menu-row">
              <button
                type="button"
                className="btn-outline"
                onClick={() => void onCreateSubsession(thread)}
                title="在当前会话下派生一个树状子会话"
              >
                + 子会话
              </button>
              <button
                type="button"
                className="btn-outline inspector-trigger"
                onClick={onToggleInspector}
                aria-expanded={inspectorOpen}
                aria-controls="workspace-inspector"
              >
                <WorkbenchIcon name="panel" size={16} />{inspectorOpen ? '收起成果' : '查看成果'}
              </button>
            </div>

            <div className="spine-menu-section">
              <span className="spine-menu-label">会话模式</span>
              <select
                className="select-mini"
                style={{ width: '100%' }}
                value={thread.mode}
                disabled={isRunning}
                onChange={async e => {
                  const nextMode = e.target.value as ThreadMode;
                  try {
                    const updated = await studioApi.updateThread(thread.id, { mode: nextMode });
                    onThreadUpdated(updated);
                  } catch (err) {
                    setErrorMsg(err instanceof Error ? err.message : '模式切换失败');
                  }
                }}
                aria-label="会话模式"
              >
                <option value="autopilot">自动拆解直播 (派发任务→拆子树→从无到有)</option>
                <option value="chat">自由会话 (DeepSeek 直连)</option>
                <option value="pipeline">研发流水线 (Codex→DeepSeek→Antigravity)</option>
                <option value="major">重大双验收 (增加 Codex 复核)</option>
              </select>
            </div>

            {thread.mode !== 'chat' && thread.stages.length > 0 && (
              <>
                <div className="spine-menu-divider" />
                <div className="spine-menu-section">
                  <span className="spine-menu-label">
                    阶段进度 {thread.stages.filter(stage => stage.status === 'completed').length}/{thread.stages.length}
                    {thread.round > 0 && ` · 自循环 R${thread.round}/${thread.autoAdvance?.maxAutoRounds ?? 5}`}
                  </span>
                  {thread.stages.map(st => {
                    const status = stagePresentationStatus(st, thread.status);
                    const elapsed = formatDuration(st.startedAt, st.finishedAt ?? (isRunning ? null : thread.updatedAt), nowTick);
                    return (
                      <button
                        key={st.id}
                        type="button"
                        className="mem-row"
                        style={{ textAlign: 'left', width: '100%', cursor: st.childThreadId ? 'pointer' : 'default' }}
                        disabled={!st.childThreadId}
                        onClick={() => st.childThreadId && onSelectThread(st.childThreadId)}
                        title={st.childThreadId ? `进入子会话：${st.title}` : st.title}
                      >
                        <span className={stageDot({ ...st, status })} />
                        <span className="nm">{st.actor} · {st.title}</span>
                        <span className="meta">{elapsed}</span>
                      </button>
                    );
                  })}
                </div>
              </>
            )}
          </div>
        </details>
      </header>

      <div className="chat-scroll" ref={scrollRef}>
        {/* 上游记忆：一行可展开，不再占横幅高度 */}
        {ancestors.length > 0 && (
          <div className="mem-strip">
            <button
              type="button"
              className="mem-toggle"
              aria-expanded={ancestorsOpen}
              onClick={() => setAncestorsOpen(v => !v)}
              title={`上游 ${ancestors.length} 层：${[...ancestors].reverse().map(a => a.title).join(' ‹ ')}`}
            >
              <span className={ancestorStats.summarizedCount === ancestors.length ? 'dot ok' : 'dot'} />
              <span>
                承接上游 {ancestors.length}{ancestorsOmitted > 0 ? `+${ancestorsOmitted}` : ''} 层记忆
                {' · '}{ancestorStats.summarizedCount} 层已总结
                {' · '}{ancestorStats.totalMessages} 条记录
              </span>
              <WorkbenchIcon name="chevron-down" size={12} />
            </button>
            {ancestorsOpen && (
              <div className="mem-list">
                {ancestorsOmitted > 0 && (
                  <div className="mem-omitted">
                    更早的 {ancestorsOmitted} 层超出单次继承深度上限（{MAX_INHERITED_ANCESTOR_DEPTH} 层），本次未继承
                  </div>
                )}
                {ancestorStats.list.map(item => (
                  <div className="mem-row" key={item.ancestor.id} style={{ paddingLeft: 10 + (item.layer - 1) * 14 }}>
                    <span className={item.fresh ? 'dot ok' : 'dot'} />
                    <span className="lvl">上层 {item.layer}</span>
                    <button
                      type="button"
                      className="nm"
                      style={{ padding: 0 }}
                      title={`打开「${item.ancestor.title}」`}
                      onClick={() => onSelectThread(item.ancestor.id)}
                    >
                      {item.ancestor.title}
                    </button>
                    <span className="meta">{item.usableCount} 条 · {item.summarized ? '已总结' : '待总结'}</span>
                    {item.ancestor.contextSummary && (
                      <button
                        type="button"
                        className="act"
                        onClick={() => setOpenAncestorId(prev => (prev === item.ancestor.id ? null : item.ancestor.id))}
                      >
                        {openAncestorId === item.ancestor.id ? '收起摘要' : '看摘要'}
                      </button>
                    )}
                  </div>
                ))}
                {parentThread && (
                  <div className="mem-row">
                    <span className="lvl">上层记忆</span>
                    <button
                      type="button"
                      className="act"
                      style={{ marginLeft: 'auto' }}
                      disabled={summarizingParent || parentThread.status === 'running' || isRunning}
                      onClick={() => void handleSummarizeParent()}
                    >
                      {summarizingParent ? '正在总结…' : parentSummaryFresh ? '重新总结上层' : '立即总结上层'}
                    </button>
                  </div>
                )}
                {openAncestorSummary?.contextSummary && (
                  <div className="parent-memory-body" style={{ margin: '6px 8px 8px' }}>
                    <div className="parent-memory-body-head">
                      「{openAncestorSummary.title}」摘要 · 基于 {openAncestorSummary.contextSummary.messageCount} 条记录
                    </div>
                    <MarkdownView content={openAncestorSummary.contextSummary.text} />
                  </div>
                )}
              </div>
            )}
          </div>
        )}


        {thread.messages.length === 0 ? (
          thread.mode === 'chat' ? (
            <div className="empty-hero">
              <h3>{project?.name ?? thread.projectName} · 自由会话</h3>
              <p>
                {parentThread
                  ? `当前为「${parentThread.title}」的树状子会话；发送消息前会首先总结母对话全部关键内容，再承接上下文继续推进。`
                  : '可直接对话、整理资料、分析代码或生成交互原型；右侧栏可随时切到「浏览器 / 文档 / 代码 / 产品演示」。'}
              </p>
              <div className="chat-starter-grid">
                {QUICK_CHAT_STARTERS.map(item => (
                  <button
                    key={item.label}
                    type="button"
                    className="starter-chip"
                    onClick={() => setText(item.prompt)}
                  >
                    <b>{item.label}</b>
                    <span>{item.prompt}</span>
                  </button>
                ))}
              </div>
              <div style={{ fontSize: 11.5, color: 'var(--muted)' }}>
                关联目录：<span className="mono">{thread.cwd}</span>
              </div>
            </div>
          ) : thread.mode === 'autopilot' ? (
            <div className="empty-hero">
              <h3>{project?.name ?? thread.projectName} · 自动拆解直播台</h3>
              <p>
                您只需要派发一句话目标，AI 会自动在左侧树状生成可追踪的子任务节点，并从零开始依次写文件、写代码、点亮右侧「产品演示」实时演进界面。
              </p>
              <div className="chat-starter-grid">
                {QUICK_AUTOPILOT_STARTERS.map(item => (
                  <button
                    key={item.label}
                    type="button"
                    className="starter-chip"
                    onClick={() => setText(item.prompt)}
                  >
                    <b>{item.label}</b>
                    <span>{item.prompt}</span>
                  </button>
                ))}
              </div>
              <div style={{ fontSize: 11.5, color: 'var(--muted)' }}>
                目标目录：<span className="mono">{thread.cwd}</span>
              </div>
            </div>
          ) : (
            <div className="empty-hero">
              <h3>{MODE_LABELS[thread.mode]}</h3>
              <p>当前工作目录：<span className="mono">{thread.cwd}</span></p>
              <div className="flow-preview">
                <div className="flow-step">
                  <b>1. Codex 读取与计划</b>
                  <span>只读扫描需求文档与项目现状，产出清晰实施计划</span>
                </div>
                <div className="flow-step">
                  <b>2. DeepSeek 开发实现</b>
                  <span>按计划改码并验证，右侧栏实时显示改动、文档与演示</span>
                </div>
                <div className="flow-step">
                  <b>3. Antigravity 验收</b>
                  <span>独立审阅最终 Diff；不通过自动停下并支持一键返工</span>
                </div>
              </div>
            </div>
          )
        ) : (
          thread.messages.map((msg, idx) => {
            if (msg.role === 'user') {
              return (
                <div key={msg.id} className="msg-user-wrap">
                  <div className="msg-user">
                    <div>{msg.text}</div>
                    {(msg.documentName || (msg.references && msg.references.length > 0)) && (
                      <div className="msg-meta-row">
                        {msg.documentName && <span className="badge-soft">文档: {msg.documentName}</span>}
                        {msg.references?.map(r => (
                          <span key={r.id} className="badge-soft">引用: {r.title}</span>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              );
            }

            const isLatestPass =
              idx === thread.messages.length - 1 &&
              thread.status === 'completed' &&
              thread.reviewDecision === 'PASS';

            const canLiveCollapse =
              liveBroadcast &&
              msg.kind === 'stage_result' &&
              idx < thread.messages.length - 1 &&
              msg.text.length > 260;
            const isExpanded = !canLiveCollapse || Boolean(expandedMsgIds[msg.id]);
            const pendingQuestion = msg.kind === 'question' && thread.question?.status === 'pending' && thread.question.id === msg.id
              ? thread.question
              : null;

            // 阶段分隔条：同一阶段的第一条消息前插一条，阶段信息随消息流往下读，不再抬头看顶栏
            const prevMsg = idx > 0 ? thread.messages[idx - 1] : undefined;
            const startsStage =
              Boolean(msg.actor) &&
              msg.role === 'assistant' &&
              msg.kind !== 'error' &&
              msg.kind !== 'question' &&
              !(prevMsg && prevMsg.role === 'assistant' && prevMsg.actor === msg.actor);
            const stageRecord = startsStage ? thread.stages.find(st => st.actor === msg.actor) ?? null : null;
            const stageStatus = stageRecord ? stagePresentationStatus(stageRecord, thread.status) : null;
            const stageElapsed = stageRecord
              ? formatDuration(stageRecord.startedAt, stageRecord.finishedAt ?? (isRunning ? null : thread.updatedAt), nowTick)
              : '';
            const stageVerdict = !stageRecord
              ? null
              : msg.decision === 'PASS' || (thread.reviewDecision === 'PASS' && thread.status === 'completed' && stageRecord.actor === 'Antigravity')
                ? { tone: 'pass', text: '通过' }
                : stageStatus === 'running'
                  ? { tone: 'run', text: '进行中' }
                  : stageStatus === 'failed' || msg.decision === 'REWORK'
                    ? { tone: 'err', text: '返工' }
                    : stageStatus === 'completed'
                      ? { tone: 'ok', text: '完成' }
                      : null;

            return (
              <Fragment key={msg.id}>
              {startsStage && (
                <div className="stage-row">
                  <span className="label">
                    <span className={stageRecord ? stageDot({ ...stageRecord, status: stageStatus ?? stageRecord.status }) : 'dot'} />
                    {stageRecord ? `${stageRecord.actor} · ${stageRecord.title}` : msg.actor}
                  </span>
                  <span className="rule" />
                  {stageElapsed && <span className="meta mono">{stageElapsed}</span>}
                  {stageVerdict?.tone === 'pass' ? (
                    <span className="stage-stamp">通过</span>
                  ) : stageVerdict ? (
                    <span className={`verdict ${stageVerdict.tone}`}>{stageVerdict.text}</span>
                  ) : null}
                </div>
              )}
              <div className={`msg-card${msg.kind === 'error' ? ' error' : ''}${msg.kind === 'question' ? ' question' : ''}`}>
                <div className="msg-card-hd">
                  <div className="msg-card-title">
                    {msg.actor && <span className={actorClass(msg.actor)}>{msg.actor}</span>}
                    <span>{msg.title ?? '回复'}</span>
                    {msg.decision && (
                      <span
                        className="badge-soft"
                        style={{
                          color: msg.decision === 'PASS' ? 'var(--green)' : 'var(--red)',
                          borderColor: msg.decision === 'PASS' ? 'var(--green)' : 'var(--red)',
                        }}
                      >
                        {msg.decision === 'PASS' ? '验收通过' : '需返工'}
                      </span>
                    )}
                  </div>
                  {/* 同级动作收进 ⋯，标题行只留一个可点的上下文入口 */}
                  <details className="msg-more">
                    <summary title="这条消息的更多操作" aria-label="这条消息的更多操作">
                      <WorkbenchIcon name="more" size={15} />
                    </summary>
                    <div className="msg-more-body">
                      {canLiveCollapse && (
                        <button
                          type="button"
                          className="msg-more-item"
                          onClick={() => setExpandedMsgIds(prev => ({ ...prev, [msg.id]: !prev[msg.id] }))}
                        >
                          {isExpanded ? '收起详情' : '展开全文'}
                        </button>
                      )}
                      {msg.artifactName && (
                        <button
                          type="button"
                          className="msg-more-item"
                          onClick={() => onOpenDisplayTab('docs', msg.artifactName!)}
                        >
                          在右侧看文档
                        </button>
                      )}
                      {msg.role === 'assistant' && msg.kind !== 'error' && msg.kind !== 'question' && (
                        <button
                          type="button"
                          className="msg-more-item"
                          onClick={() => handleForkFromMessage(msg)}
                          title="基于此回复创建一个子会话分支继续探讨"
                        >
                          派生子会话
                        </button>
                      )}
                    </div>
                  </details>
                </div>

                {pendingQuestion ? (
                  <div className="msg-card-body msg-card-question-body">
                    <QuestionForm key={pendingQuestion.id} threadId={thread.id} question={pendingQuestion} onThreadUpdated={onThreadUpdated} />
                  </div>
                ) : isExpanded ? (
                  <div className="msg-card-body">
                    {msg.kind === 'error' ? msg.text : <MarkdownView content={msg.text} />}
                  </div>
                ) : (
                  <div className="msg-card-body compact">
                    {buildLiveSummary(msg.text)}
                  </div>
                )}

                {msg.toolEvents && msg.toolEvents.length > 0 && (
                  <>
                    <ExecutionDetails tools={msg.toolEvents} active={isRunning} />
                    <div className="message-output-links">
                    <button type="button" className="btn-outline" style={{ height: 22, fontSize: 11 }} onClick={() => onOpenDisplayTab('code')}>
                      查看代码
                    </button>
                    <button type="button" className="btn-outline" style={{ height: 28, fontSize: 13 }} onClick={() => onOpenDisplayTab('demo')} title={previewAvailable === false ? '尚未发现预览文件或服务地址，打开预览设置' : '打开产品预览'}>
                      {previewAvailable === false ? '设置产品预览' : previewAvailable ? '打开产品预览' : '查看产品预览'}
                    </button>
                    </div>
                  </>
                )}

                {isLatestPass && (
                  <div className="gate-bar" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 8 }}>
                    <span style={{ fontSize: 12.5, color: 'var(--green)', fontWeight: 500 }}>
                      独立验收已通过，可在右侧核对最终代码或直接提交推送
                    </span>
                    <span style={{ fontSize: 13, color: 'var(--muted)', lineHeight: 1.7, maxWidth: 580 }}>
                      仅提交本轮可归属且已审阅的{' '}
                      <b style={{ color: 'var(--ink)' }}>{thread.reviewedPaths?.length ?? 0}</b>{' '}
                      个文件。任务前已有改动、新暂存内容和验收后变化会阻止提交。
                    </span>
                    <button
                      type="button"
                      className="btn-green"
                      onClick={handlePush}
                      disabled={(thread.reviewedPaths?.length ?? 0) === 0}
                      title={
                        (thread.reviewedPaths?.length ?? 0) === 0
                          ? '本轮没有可归属的已审阅改动，无法安全交付'
                          : undefined
                      }
                    >
                      提交并推送到已有 Git 上游
                    </button>
                  </div>
                )}
              </div>
              </Fragment>
            );
          })
        )}

        <AgentInteractionPanel thread={thread} onThreadUpdated={onThreadUpdated} />

        {runningStage && (
          <div className="msg-card live-work-card">
            <div className="msg-card-hd">
              <div className="msg-card-title">
                <span className={actorClass(runningStage.actor)}>{runningStage.actor}</span>
                <span className="dot busy" />
                <span>{runningStage.title} · 正在实时执行</span>
              </div>
            </div>
            {runningStage.liveText && <div className="live-headline">{buildLiveSummary(runningStage.liveText)}</div>}
            <details className="execution-details live-log-details"><summary>实时执行记录 <span className="execution-count">{runningStage.liveLogs?.length ?? 0} 条</span></summary>
            <div className="live-work-logs" ref={liveLogsRef}>
              {(runningStage.liveLogs && runningStage.liveLogs.length > 0
                ? runningStage.liveLogs
                : runningStage.liveText
                  ? [runningStage.liveText]
                  : ['正在等待模型返回工作轨迹…']
              ).map((line, i) => (
                <div key={i} className="live-work-line mono">
                  <span className="live-work-idx">{String(i + 1).padStart(2, '0')}</span>
                  <span>{line}</span>
                </div>
              ))}
            </div>
            </details>
            {runningStage.toolEvents && runningStage.toolEvents.length > 0 && <ExecutionDetails tools={runningStage.toolEvents} active />}
          </div>
        )}

        {errorMsg && (
          <div className="msg-card error">
            <div className="msg-card-body">{errorMsg}</div>
          </div>
        )}
      </div>

      <div
        className={`composer-wrap${dragActive ? ' composer-drag' : ''}`}
        onDragOver={event => {
          if (!event.dataTransfer?.types?.includes('Files')) return;
          event.preventDefault();
          setDragActive(true);
        }}
        onDragLeave={event => {
          if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
          setDragActive(false);
        }}
        onDrop={handleDrop}
      >
        <div className="composer-box">
          {(attachedDoc || pendingRefs.length > 0) && (
            <div className="composer-chips">
              {attachedDoc && (
                <span className="attach-chip">
                  {attachedDoc.kind === 'image' && attachedDoc.base64 && attachedDoc.mime ? (
                    <>
                      <img
                        className="attach-thumb"
                        src={`data:${attachedDoc.mime};base64,${attachedDoc.base64}`}
                        alt={attachedDoc.name}
                      />
                      <span>图片: {attachedDoc.name}</span>
                    </>
                  ) : (
                    <span>文档: {attachedDoc.name} ({attachedDoc.characters} 字)</span>
                  )}
                  <button type="button" onClick={() => setAttachedDoc(null)}>×</button>
                </span>
              )}
              {pendingRefs.map(ref => (
                <span key={ref.id} className="attach-chip">
                  <span>引用: {ref.title}</span>
                  <button type="button" onClick={() => onClearRef(ref.id)}>×</button>
                </span>
              ))}
            </div>
          )}

          <textarea
            className="composer-textarea"
            placeholder={
              thread.mode === 'autopilot'
                ? '描述任务，自动拆解并推进…'
                : thread.mode === 'chat'
                  ? '输入问题或任务…'
                  : '描述开发需求，开始计划、开发与验收…'
            }
            aria-label="会话输入"
            value={text}
            onChange={e => setText(e.target.value)}
            onPaste={handlePaste}
            onKeyDown={e => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void handleSend();
              }
            }}
          />

          <div className="composer-bar">
            <div className="composer-left">
              <input
                ref={fileInputRef}
                type="file"
                accept=".md,.markdown,.txt,.json,.csv,.docx,.pdf,.png,.jpg,.jpeg,.webp,.gif"
                style={{ display: 'none' }}
                onChange={e => {
                  void handleFileUpload(e.target.files?.[0]);
                  e.target.value = '';
                }}
              />
              <button
                type="button"
                className="btn-outline"
                onClick={() => fileInputRef.current?.click()}
                title="附加文档或图片（MD/TXT/Word/PDF/PNG/JPG/WEBP/GIF），也可直接粘贴或拖入"
              >
                + 文档/图片
              </button>
              <select
                className="select-mini"
                value={modelOptions.includes(normalizeDeepSeekModel(thread.model, defaultModel)) ? normalizeDeepSeekModel(thread.model, defaultModel) : modelOptions[0]}
                disabled={isRunning}
                title={MODEL_HINTS[thread.model] ?? '选择 DeepSeek 模型'}
                onChange={async e => {
                  const nextModel = e.target.value;
                  try {
                    const updated = await studioApi.updateThread(thread.id, { model: nextModel });
                    onThreadUpdated(updated);
                  } catch (error) {
                    setErrorMsg(error instanceof Error ? error.message : '切换模型失败');
                  }
                }}
                aria-label="DeepSeek 模型"
              >
                {modelOptions.map(value => (
                  <option key={value} value={value} title={MODEL_HINTS[value] ?? value}>
                    {DEEPSEEK_MODEL_LABELS[value]}
                  </option>
                ))}
              </select>
            </div>

            <div className="composer-right">
              {isRunning ? (
                <button
                  type="button"
                  className="btn-danger"
                  onClick={() => { void studioApi.cancelThread(thread.id).then(onThreadUpdated); }}
                >
                  停止执行
                </button>
              ) : (
                <button
                  type="button"
                  className="send-circle"
                  disabled={!text.trim() || busy}
                  onClick={() => void handleSend()}
                  title="发送消息"
                  aria-label={busy ? '正在发送' : '发送消息'}
                >
                  ↑
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
