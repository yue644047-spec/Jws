import { useCallback, useEffect, useRef, useState } from 'react';
import { studioApi } from '../api';
import type { LiveMessage, LivePublication, LiveSettings, LiveSnapshot } from '../../../shared/live-interaction';
import type { ReferencedHubItem } from '../types';

type Crop = { x: number; y: number; width: number; height: number };
type Frame = { dataUrl: string; width: number; height: number };
const statusLabels: Record<LiveMessage['status'], string> = { queued: '待选', generating: '生成中', draft: '待播出', published: '已播出', dismissed: '已跳过', failed: '回答失败', adopted: '已加入草稿' };
const errorText = (error: unknown) => error instanceof Error ? error.message : '操作失败，请重试';

function LiveCapture({ enabled, onStart, onState }: { enabled: boolean; onStart: () => Promise<void>; onState: (state: LiveSnapshot) => void }) {
  const [sources, setSources] = useState<Array<{ id: string; title: string }>>([]);
  const [sourceId, setSourceId] = useState('');
  const [preview, setPreview] = useState<Frame | null>(null);
  const [crop, setCrop] = useState<Crop | null>(null);
  const [capturing, setCapturing] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const startPoint = useRef<{ x: number; y: number } | null>(null);
  const selectionVersion = useRef(0);
  const video = useRef<HTMLVideoElement | null>(null);
  const stream = useRef<MediaStream | null>(null);
  const desktop = window.workbenchDesktop;

  const refresh = async () => {
    setError(''); setBusy(true);
    try {
      const windows = await desktop!.listLiveSources!(); setSources(windows);
      if (!windows.length) setError('未发现直播伴侣窗口。打开你自己的直播伴侣，再点“刷新窗口”。');
    } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  };

  useEffect(() => { if (window.workbenchDesktop?.listLiveSources) void refresh(); }, []);

  const grab = useCallback(async (): Promise<Frame> => {
    if (window.workbenchDesktop?.captureLiveFrame && sourceId) return window.workbenchDesktop.captureLiveFrame(sourceId);
    const element = video.current;
    if (!element || !element.videoWidth) throw new Error('窗口共享已结束，请重新选择');
    const canvas = document.createElement('canvas'); canvas.width = element.videoWidth; canvas.height = element.videoHeight;
    canvas.getContext('2d')!.drawImage(element, 0, 0);
    return { dataUrl: canvas.toDataURL('image/png'), width: canvas.width, height: canvas.height };
  }, [sourceId]);

  const chooseDesktop = async (id: string) => {
    const version = ++selectionVersion.current;
    setCapturing(false); setCrop(null); setError(''); setSourceId(id); setPreview(null);
    if (!id) return;
    try { const next = await desktop!.captureLiveFrame!(id); if (version === selectionVersion.current) setPreview(next); } catch (e) { if (version === selectionVersion.current) setError(errorText(e)); }
  };

  const chooseBrowser = async () => {
    setError(''); setCapturing(false); setCrop(null);
    try {
      stream.current?.getTracks().forEach(track => track.stop());
      const media = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
      stream.current = media;
      const element = document.createElement('video'); element.muted = true; element.srcObject = media;
      video.current = element; await element.play();
      media.getVideoTracks()[0].addEventListener('ended', () => { setCapturing(false); setPreview(null); setError('窗口共享已结束，请重新选择'); });
      const canvas = document.createElement('canvas'); canvas.width = element.videoWidth; canvas.height = element.videoHeight;
      canvas.getContext('2d')!.drawImage(element, 0, 0);
      setPreview({ dataUrl: canvas.toDataURL('image/png'), width: canvas.width, height: canvas.height });
    } catch (e) { setError(errorText(e)); }
  };

  useEffect(() => () => { stream.current?.getTracks().forEach(track => track.stop()); }, []);
  useEffect(() => {
    if (!enabled) setCapturing(false);
  }, [enabled]);
  useEffect(() => {
    if (!capturing || !enabled || !crop) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const frame = await grab();
        if (stopped) return;
        const image = new Image(); image.src = frame.dataUrl; await image.decode();
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(frame.width * crop.width)); canvas.height = Math.max(1, Math.round(frame.height * crop.height));
        canvas.getContext('2d')!.drawImage(image, Math.round(frame.width * crop.x), Math.round(frame.height * crop.y), canvas.width, canvas.height, 0, 0, canvas.width, canvas.height);
        const state = await studioApi.recognizeLiveFrame(canvas.toDataURL('image/png').split(',')[1]);
        if (!stopped) { onState(state); setPreview(frame); timer = setTimeout(() => { void poll(); }, 1500); }
      } catch (e) { if (!stopped) { setError(errorText(e)); setCapturing(false); } }
    };
    void poll();
    return () => { stopped = true; clearTimeout(timer); };
  }, [capturing, enabled, crop, grab, onState]);

  const point = (event: React.PointerEvent<HTMLDivElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    return { x: Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width)), y: Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height)) };
  };

  return <section className="live-capture-settings">
    <div className="live-section-heading"><b>读取自己的直播伴侣</b><span>{capturing ? '正在采集' : '未采集'}</span></div>
    {desktop?.listLiveSources ? <div className="live-inline-controls">
      <select aria-label="直播伴侣窗口" value={sourceId} disabled={capturing} onChange={event => { void chooseDesktop(event.target.value); }}>
        <option value="">选择直播伴侣窗口</option>
        {sources.map(source => <option key={source.id} value={source.id}>{source.title}</option>)}
      </select>
      <button type="button" className="btn-outline" disabled={busy || capturing} onClick={() => { void refresh(); }}>刷新窗口</button>
    </div> : <button type="button" className="btn-outline" disabled={capturing} onClick={() => { void chooseBrowser(); }}>选择直播伴侣窗口</button>}
    {preview && <>
      <p className="live-help">拖动框选弹幕区域，保留昵称和完整内容。采集时请保持窗口打开。</p>
      <div className={`live-crop-preview${capturing ? ' capturing' : ''}`} style={{ aspectRatio: `${preview.width} / ${preview.height}` }}
        onPointerDown={event => { if (capturing) return; event.currentTarget.setPointerCapture(event.pointerId); startPoint.current = point(event); setCrop(null); }}
        onPointerMove={event => { if (!startPoint.current || capturing) return; const end = point(event), start = startPoint.current; setCrop({ x: Math.min(start.x, end.x), y: Math.min(start.y, end.y), width: Math.abs(end.x - start.x), height: Math.abs(end.y - start.y) }); }}
        onPointerUp={() => { startPoint.current = null; if (crop && (crop.width < 0.03 || crop.height < 0.03)) setCrop(null); }}
        onPointerCancel={() => { startPoint.current = null; }}>
        <img src={preview.dataUrl} alt="直播伴侣窗口，拖动框选要读取的弹幕区域" draggable={false} />
        {crop && <div className="live-crop-box" style={{ left: `${crop.x * 100}%`, top: `${crop.y * 100}%`, width: `${crop.width * 100}%`, height: `${crop.height * 100}%` }} />}
      </div>
      <button type="button" className={capturing ? 'btn-outline' : 'btn-primary'} disabled={busy || (!crop && !capturing)} onClick={() => {
        if (capturing) { setCapturing(false); return; }
        setBusy(true); setError('');
        void studioApi.probeLiveOcr().then(onStart).then(() => setCapturing(true)).catch(e => setError(errorText(e))).finally(() => setBusy(false));
      }}>{busy ? '正在连接…' : capturing ? '停止采集' : '开始采集弹幕'}</button>
    </>}
    {error && <p className="live-error" role="alert">{error}</p>}
  </section>;
}

export function LiveInteractionPanel({ open, threadId, onClose, onAdopt }: { open: boolean; threadId: string | null; onClose: () => void; onAdopt: (item: ReferencedHubItem) => void }) {
  const [state, setState] = useState<LiveSnapshot | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [voice, setVoice] = useState(false);
  const [speaking, setSpeaking] = useState(false);
  const [testText, setTestText] = useState('');
  const [port, setPort] = useState('1224');
  const [ocrStatus, setOcrStatus] = useState('尚未检测');
  const seenPublication = useRef<string | null | undefined>(undefined);
  const voiceRef = useRef(false);
  const selected = state?.messages.find(message => message.id === selectedId) ?? null;

  const acceptState = useCallback((next: LiveSnapshot) => setState(previous => {
    if (previous && (previous.settings.threadId !== next.settings.threadId || previous.revision > next.revision)) return previous;
    return next;
  }), []);

  const act = async (operation: () => Promise<unknown>) => {
    setBusy(true); setError('');
    try { await operation(); } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  };
  const configure = async (patch: Partial<LiveSettings>) => { const next = await studioApi.configureLive(patch); acceptState(next); return next; };

  useEffect(() => {
    let stopped = false, timer: ReturnType<typeof setTimeout>;
    setState(null); setSelectedId(null); setVoice(false); setSpeaking(false); seenPublication.current = undefined;
    void studioApi.configureLive({ threadId, enabled: false, autoReply: false }).then(next => {
      if (stopped) return;
      setState(next); setPort(String(next.settings.ocrPort));
      const poll = async () => {
        try { const snapshot = await studioApi.livePulse(Boolean(window.speechSynthesis?.speaking || window.speechSynthesis?.pending)); if (!stopped) acceptState(snapshot); }
        catch (e) { if (!stopped) setError(errorText(e)); }
        if (!stopped) timer = setTimeout(() => { void poll(); }, 1200);
      };
      timer = setTimeout(() => { void poll(); }, 1200);
    }).catch(e => { if (!stopped) setError(errorText(e)); });
    return () => {
      stopped = true; clearTimeout(timer); window.speechSynthesis?.cancel(); voiceRef.current = false;
      void studioApi.configureLive({ enabled: false, autoReply: false }).catch(() => {});
    };
  }, [threadId]);

  useEffect(() => { setDraft(selected?.answer ?? ''); }, [selectedId, selected?.answer]);

  const speak = useCallback((publication: LivePublication) => {
    if (!window.speechSynthesis) { setError('当前环境没有系统语音，字幕仍可使用'); return; }
    const voices = window.speechSynthesis.getVoices();
    const chinese = voices.find(item => /^zh(?:-|_)/iu.test(item.lang));
    if (voices.length && !chinese) { setError('系统没有可用的中文语音，请先在 Windows 中安装中文语音包'); return; }
    window.speechSynthesis.cancel();
    const utterance = new SpeechSynthesisUtterance(publication.answer); utterance.lang = 'zh-CN'; utterance.rate = 1.08;
    if (chinese) utterance.voice = chinese;
    utterance.onstart = () => setSpeaking(true);
    utterance.onend = () => setSpeaking(false);
    utterance.onerror = () => { setSpeaking(false); setError('语音播放失败，回答已保留在字幕中'); };
    window.speechSynthesis.speak(utterance);
  }, []);

  useEffect(() => {
    const publication = state?.publication;
    if (seenPublication.current === undefined) { if (state) seenPublication.current = publication?.id ?? null; return; }
    if (publication && publication.id !== seenPublication.current) { seenPublication.current = publication.id; if (voiceRef.current) speak(publication); }
    if (!state?.settings.enabled) { window.speechSynthesis?.cancel(); setSpeaking(false); }
  }, [state, speak]);

  const queue = state?.messages.filter(message => !['dismissed', 'adopted'].includes(message.status)).slice().reverse() ?? [];
  const openAudience = async () => {
    if (window.workbenchDesktop?.openLiveAudience) await window.workbenchDesktop.openLiveAudience();
    else window.open('/?liveAudience=1', 'jws-live-audience', 'width=1120,height=680');
  };

  return <aside className={`live-interaction-panel${open ? ' is-open' : ''}`} aria-label="直播弹幕互动" hidden={!open}>
    <header className="live-interaction-header"><div><h2>弹幕互动</h2><p>你掌握节奏，AI 回应观众</p></div><button type="button" className="tb-icon-btn" aria-label="收起弹幕互动" onClick={onClose}>×</button></header>
    <div className="live-interaction-scroll">
      {error && <p className="live-error" role="alert">{error}</p>}
      {!state ? <p className="live-help">{error ? '后台新增功能需要重启工作台后加载。' : '正在连接互动后台…'}</p> : <>
        <div className="live-sticky-controls"><div className="live-session-controls">
          <button type="button" className={state.settings.enabled ? 'btn-outline' : 'btn-primary'} disabled={busy && !state.settings.enabled} onClick={() => { if (state.settings.enabled) { window.speechSynthesis?.cancel(); setSpeaking(false); } void act(async () => { await configure({ enabled: !state.settings.enabled }); }); }}>{state.settings.enabled ? '暂停互动' : '开始互动'}</button>
          <button type="button" className="btn-outline" onClick={() => { void act(openAudience); }}>打开直播字幕</button>
          <span className="live-session-status">{state.settings.enabled ? '互动已开启' : '互动已暂停'}</span>
        </div>
        <div className="live-mode-controls">
          <label><input type="checkbox" checked={state.settings.autoReply} disabled={busy} onChange={event => { void act(async () => { await configure({ autoReply: event.target.checked }); }); }} />自动挑选回答</label>
          <label><input type="checkbox" checked={voice} onChange={event => { setVoice(event.target.checked); voiceRef.current = event.target.checked; if (!event.target.checked) { window.speechSynthesis?.cancel(); setSpeaking(false); } }} />语音播报</label>
          <label>间隔 <select aria-label="自动回答间隔" value={state.settings.cooldownSeconds} onChange={event => { void act(async () => { await configure({ cooldownSeconds: Number(event.target.value) }); }); }}>{[20, 30, 45, 60, 90, 120].map(value => <option key={value} value={value}>{value} 秒</option>)}</select></label>
          <button type="button" className="btn-outline" disabled={!speaking && !voice} onClick={() => { window.speechSynthesis?.cancel(); setSpeaking(false); }}>停止播报</button>
        </div>
        </div>
        {state.lastError && <p className="live-error" role="status">{state.lastError}</p>}
        <details className="live-setup" open={!state.lastFrameAt}>
          <summary>弹幕来源与识别设置 <span>{state.lastFrameAt ? `已识别 ${state.frames} 帧 · ${state.ocrDurationMs ?? 0} ms` : '尚未采集'}</span></summary>
          <div className="live-inline-controls"><label>OCR 端口 <input aria-label="OCR 端口" type="number" min="1024" max="65535" value={port} onChange={event => setPort(event.target.value)} /></label>
            {window.workbenchDesktop?.startLiveOcr && <button type="button" className="btn-outline" disabled={busy} onClick={() => { void act(async () => { await window.workbenchDesktop!.startLiveOcr!(); let last: unknown; for (let attempt = 0; attempt < 6; attempt++) { try { await studioApi.probeLiveOcr(); setOcrStatus('已连接 Umi-OCR'); return; } catch (e) { last = e; await new Promise(resolveWait => setTimeout(resolveWait, 800)); } } throw last; }); }}>启动识别服务</button>}
            <button type="button" className="btn-outline" disabled={busy} onClick={() => { void act(async () => { await configure({ ocrPort: Number(port) }); await studioApi.probeLiveOcr(); setOcrStatus('已连接 Umi-OCR'); }); }}>检测连接</button><span className="live-help">{ocrStatus}</span></div>
          <LiveCapture enabled={state.settings.enabled} onStart={async () => { await configure({ enabled: true }); }} onState={acceptState} />
        </details>
        <div className="live-queue-heading"><h3>候选弹幕</h3><span>{queue.filter(message => message.status === 'queued').length} 条待选</span></div>
        <div className="live-message-list">
          {!queue.length && <p className="live-empty">弹幕会出现在这里。选中一个问题，检查 AI 回答后播出。</p>}
          {queue.map(message => <button type="button" key={message.id} className={`live-message-row${selectedId === message.id ? ' selected' : ''}`} onClick={() => setSelectedId(message.id)}>
            <span className="live-message-meta"><b>{message.nickname}</b><span>{message.kind === 'suggestion' ? '功能建议 · ' : ''}{statusLabels[message.status]}{message.repeats > 1 ? ` · ${message.repeats} 次提及` : ''}</span></span>
            <span className="live-message-text">{message.text}</span>
          </button>)}
        </div>
        {selected && <section className="live-answer-editor" key={selected.id}>
          <div className="live-section-heading"><b>回答「{selected.nickname}」</b><button type="button" className="btn-outline" disabled={busy || Boolean(state.generatingId) || !state.settings.enabled || !['queued', 'failed', 'draft'].includes(selected.status)} onClick={() => { void act(async () => acceptState(await studioApi.answerLiveMessage(selected.id))); }}>{selected.status === 'generating' ? '正在生成…' : '生成回答'}</button></div>
          <p>{selected.text}</p>
          <textarea aria-label="准备播出的回答" value={draft} maxLength={240} rows={4} placeholder="生成回答后可在这里修改，播出时同步显示字幕。" onChange={event => setDraft(event.target.value)} />
          {selected.error && <p className="live-error">{selected.error}</p>}
          <div className="live-inline-controls">
            <button type="button" className="btn-primary" disabled={busy || selected.status !== 'draft' || !draft.trim() || !state.settings.enabled} onClick={() => { void act(async () => acceptState(await studioApi.publishLiveMessage(selected.id, draft))); }}>播出回答</button>
            <button type="button" className="btn-outline" disabled={busy || selected.status === 'adopted' || !threadId} onClick={() => { void act(async () => { const message = await studioApi.adoptLiveMessage(selected.id); onAdopt({ id: `live-${message.id}`, title: `观众建议：${message.text.slice(0, 32)}`, summary: message.text, source: '直播弹幕', app: '抖音直播伴侣' }); acceptState(await studioApi.liveState()); setSelectedId(null); }); }}>加入需求草稿</button>
            <button type="button" className="btn-outline" disabled={busy} onClick={() => { void act(async () => { acceptState(await studioApi.dismissLiveMessage(selected.id)); setSelectedId(null); }); }}>跳过</button>
          </div>
        </section>}
        <details className="live-manual-input"><summary>手动补充弹幕 / 测试链路</summary><form onSubmit={event => { event.preventDefault(); void act(async () => { const message = await studioApi.addLiveMessage('主播选题', testText); setTestText(''); acceptState(await studioApi.liveState()); setSelectedId(message.id); }); }}><input aria-label="手动补充弹幕" value={testText} maxLength={300} placeholder="粘贴一条要回答的弹幕" onChange={event => setTestText(event.target.value)} /><button className="btn-outline" disabled={busy || !state.settings.enabled || testText.trim().length < 2}>加入队列</button></form></details>
      </>}
    </div>
  </aside>;
}
