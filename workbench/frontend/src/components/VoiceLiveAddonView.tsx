import { useEffect, useRef, useState } from 'react';
import type { DirectorProject } from '../../../shared/director';
import type { Phase4AddonSnapshot } from '../../../shared/voice-live';
import { studioApi } from '../api';

export function VoiceLiveAddonView() {
  const [snapshot, setSnapshot] = useState<Phase4AddonSnapshot | null>(null);
  const [projects, setProjects] = useState<DirectorProject[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [commandText, setCommandText] = useState('');
  const [pushToTalkMode, setPushToTalkMode] = useState(true);
  const [listening, setListening] = useState(false);
  const [danmakuNick, setDanmakuNick] = useState('');
  const [danmakuText, setDanmakuText] = useState('');
  const spokenIdsRef = useRef<Set<string>>(new Set());

  const loadAll = async () => {
    try {
      const [snap, projs] = await Promise.all([studioApi.addonState(), studioApi.directorProjects()]);
      setSnapshot(snap);
      setProjects(projs);
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载语音与实况增强包状态失败');
    }
  };

  useEffect(() => {
    void loadAll();
  }, []);

  // Optional browser TTS playback synced with interrupt support
  useEffect(() => {
    if (!snapshot?.voice.enabled || typeof window === 'undefined' || !('speechSynthesis' in window)) return;
    const latestSpeaking = snapshot.ttsQueue.find(item => item.status === 'speaking');
    if (!latestSpeaking || spokenIdsRef.current.has(latestSpeaking.id)) return;
    spokenIdsRef.current.add(latestSpeaking.id);
    if (latestSpeaking.track === 'public_broadcast' || snapshot.voice.autoReadPublicProgress) {
      try {
        window.speechSynthesis.cancel();
        const utter = new SpeechSynthesisUtterance(latestSpeaking.text);
        utter.lang = snapshot.voice.ttsVoice || 'zh-CN';
        window.speechSynthesis.speak(utter);
      } catch {
        // Ignore unavailable browser TTS voice
      }
    }
  }, [snapshot?.ttsQueue, snapshot?.voice.enabled]);

  const handleToggleEnabled = async () => {
    if (!snapshot) return;
    setBusy(true);
    setError(null);
    try {
      const next = await studioApi.addonUpdateVoiceSettings({ enabled: !snapshot.voice.enabled });
      setSnapshot(next);
      setNotice(next.voice.enabled ? '已开启天璇语音与实况台增强包' : '已关闭增强包（核心自动研发完全不受影响）');
    } catch (err) {
      setError(err instanceof Error ? err.message : '切换开关失败');
    } finally {
      setBusy(false);
    }
  };

  const handleToggleWakeLock = async () => {
    if (!snapshot) return;
    setBusy(true);
    setError(null);
    try {
      const next = await studioApi.addonUpdateVoiceSettings({ liveWakeLock: !snapshot.voice.liveWakeLock });
      setSnapshot(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : '切换防误唤醒锁失败');
    } finally {
      setBusy(false);
    }
  };

  const handleSendCommand = async (overrideText?: string, forcePush = pushToTalkMode) => {
    const text = (overrideText ?? commandText).trim();
    if (!text) return;
    setBusy(true);
    setError(null);
    try {
      if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
        window.speechSynthesis.cancel();
      }
      const res = await studioApi.addonSendVoiceCommand(text, forcePush);
      setSnapshot(res.snapshot);
      setNotice(res.log.summary);
      if (!overrideText) setCommandText('');
    } catch (err) {
      setError(err instanceof Error ? err.message : '执行语音指令失败');
    } finally {
      setBusy(false);
    }
  };

  const handleInterrupt = async () => {
    setBusy(true);
    setError(null);
    try {
      if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
        window.speechSynthesis.cancel();
      }
      const res = await studioApi.addonInterruptVoice('manual_barge_in');
      setSnapshot(res.snapshot);
      setNotice(`已打断 ${String(res.interruptedCount)} 条播报。`);
    } catch (err) {
      setError(err instanceof Error ? err.message : '打断播报失败');
    } finally {
      setBusy(false);
    }
  };

  const handleBrowserMicSpeak = () => {
    const Win = window as unknown as {
      SpeechRecognition?: new () => {
        lang: string;
        interimResults: boolean;
        onresult: ((ev: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null;
        onerror: (() => void) | null;
        onend: (() => void) | null;
        start: () => void;
      };
      webkitSpeechRecognition?: new () => {
        lang: string;
        interimResults: boolean;
        onresult: ((ev: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null;
        onerror: (() => void) | null;
        onend: (() => void) | null;
        start: () => void;
      };
    };
    const Rec = Win.SpeechRecognition ?? Win.webkitSpeechRecognition;
    if (!Rec) {
      setError('当前桌面浏览器未启用本机麦克风识别 API，可直接在下方输入框输入或接本机 Sherpa-ONNX 转写。');
      return;
    }
    const rec = new Rec();
    rec.lang = 'zh-CN';
    rec.interimResults = false;
    setListening(true);
    rec.onresult = ev => {
      const spoken = ev.results[0]?.[0]?.transcript?.trim() ?? '';
      if (spoken) {
        setCommandText(spoken);
        void handleSendCommand(spoken, true);
      }
    };
    rec.onerror = () => setListening(false);
    rec.onend = () => setListening(false);
    rec.start();
  };

  const handleSwitchScene = async (sceneId: string) => {
    setBusy(true);
    setError(null);
    try {
      const obs = await studioApi.addonSwitchScene(sceneId);
      setNotice(obs.lastSwitchNote);
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : '切换镜头失败');
    } finally {
      setBusy(false);
    }
  };

  const handleIngestDanmaku = async () => {
    if (!danmakuText.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const item = await studioApi.addonIngestDanmaku(danmakuNick.trim() || '热心观众', danmakuText.trim());
      setDanmakuText('');
      setNotice(
        item.injectionFlagged
          ? `弹幕已进入草稿箱（检测到疑似提示词注入风险，已隔离防直连）`
          : `弹幕已进入「建议草稿箱」，需你人工确认后才会交由主 Agent 改图。`,
      );
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : '接收弹幕失败');
    } finally {
      setBusy(false);
    }
  };

  const handleAdoptDraft = async (draftId: string, flagged: boolean) => {
    setBusy(true);
    setError(null);
    try {
      const next = await studioApi.addonAdoptDanmaku(draftId, {
        ...(snapshot?.activeProjectId ? { projectId: snapshot.activeProjectId } : {}),
        confirmFlagged: flagged,
      });
      setSnapshot(next);
      setNotice('已采纳观众建议并交由项目主 Agent 自动更新流程图！');
    } catch (err) {
      setError(err instanceof Error ? err.message : '采纳建议失败');
    } finally {
      setBusy(false);
    }
  };

  const handleDismissDraft = async (draftId: string) => {
    setBusy(true);
    setError(null);
    try {
      const next = await studioApi.addonDismissDanmaku(draftId);
      setSnapshot(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : '忽略草稿失败');
    } finally {
      setBusy(false);
    }
  };

  if (!snapshot) {
    return <div className="asset-hub-shell"><div className="director-panel">正在加载天璇语音与实况台配置…</div></div>;
  }

  const privateItems = snapshot.ttsQueue.filter(i => i.track === 'private_headset');
  const publicItems = snapshot.ttsQueue.filter(i => i.track === 'public_broadcast');

  return (
    <div className="asset-hub-shell">
      <div className="asset-hub-header">
        <div>
          <h2>天璇语音总控与实况舞台（可选增强包）</h2>
          <p>完全解耦于研发状态机之外：关闭时自动开发与验收照常运行；开启后提供双音轨语音直控、OBS 切镜与弹幕草稿箱。</p>
        </div>

        <div className="flow-toolbar-group">
          <select
            value={snapshot.activeProjectId ?? ''}
            disabled={busy}
            onChange={e => {
              if (e.target.value) {
                void studioApi.addonSelectProject(e.target.value).then(setSnapshot);
              }
            }}
          >
            <option value="">选择绑定项目…</option>
            {projects.map(p => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>

          <button
            type="button"
            className={snapshot.voice.liveWakeLock ? 'director-btn-ghost' : 'director-btn-primary'}
            disabled={busy}
            onClick={() => void handleToggleWakeLock()}
          >
            {snapshot.voice.liveWakeLock ? '防误唤醒锁：已开启（按住说话）' : '防误唤醒锁：已关闭'}
          </button>

          <button
            type="button"
            className={snapshot.voice.enabled ? 'director-btn-success' : 'director-btn-primary'}
            disabled={busy}
            onClick={() => void handleToggleEnabled()}
          >
            {snapshot.voice.enabled ? '增强包运行中（点此关闭）' : '开启天璇语音与实况'}
          </button>
        </div>
      </div>

      {error && <div className="director-error"><span>{error}</span><button type="button" className="director-btn-ghost" onClick={() => setError(null)}>关闭</button></div>}
      {notice && <div className="director-banner-ok">{notice}</div>}

      <div className="asset-hub-grid">
        <section className="director-panel">
          <div className="director-panel-head">
            <h3>天璇语音直控与双音轨隔离</h3>
            <span className="director-count-pill">唤醒词：{snapshot.voice.wakeWord}</span>
          </div>

          <div className="addon-quick-row">
            <button type="button" className="director-btn-stop" disabled={busy} onClick={() => void handleSendCommand('天璇，急停', true)}>
              语音急停
            </button>
            <button type="button" className="director-btn-ghost" disabled={busy} onClick={() => void handleSendCommand('天璇，切到试玩镜头', true)}>
              切到试玩镜头
            </button>
            <button type="button" className="director-btn-ghost" disabled={busy} onClick={() => void handleSendCommand('天璇，播报进度', true)}>
              播报白名单进度
            </button>
            <button type="button" className="director-btn-ghost" disabled={busy} onClick={() => void handleInterrupt()}>
              立刻打断播报
            </button>
          </div>

          <div className="director-mem-row">
            <input
              placeholder="输入口令或复杂要求（如：天璇，把流程拆出物理碰撞和 HUD 血条界面）"
              value={commandText}
              onChange={e => setCommandText(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Enter' && commandText.trim() && !busy) {
                  e.preventDefault();
                  void handleSendCommand();
                }
              }}
            />
            <label className="flow-parent-chip">
              <input type="checkbox" checked={pushToTalkMode} onChange={e => setPushToTalkMode(e.target.checked)} />
              按住说话
            </label>
            <button type="button" className="director-btn-ghost" disabled={busy || listening} onClick={handleBrowserMicSpeak}>
              {listening ? '聆听中…' : '麦克风说话'}
            </button>
            <button type="button" className="director-btn-primary" disabled={busy || !commandText.trim()} onClick={() => void handleSendCommand()}>
              下发口令
            </button>
          </div>

          <div className="addon-tracks-grid">
            <div className="addon-track-box">
              <strong>私密指挥音轨（仅主播耳机可见）</strong>
              {privateItems.length === 0 ? (
                <div className="director-empty-hint">暂无私密播报</div>
              ) : (
                privateItems.slice(0, 4).map(item => (
                  <div key={item.id} className="addon-tts-item">
                    <span className="director-mem-tag">{item.status}</span> {item.text}
                  </div>
                ))
              )}
            </div>
            <div className="addon-track-box">
              <strong>公开直播音轨（已强脱敏路径与密钥）</strong>
              {publicItems.length === 0 ? (
                <div className="director-empty-hint">暂无公开播报</div>
              ) : (
                publicItems.slice(0, 4).map(item => (
                  <div key={item.id} className="addon-tts-item">
                    <span className="director-mem-tag">{item.status}</span> {item.text}
                  </div>
                ))
              )}
            </div>
          </div>

          {snapshot.commandLogs.length > 0 && (
            <div className="asset-card-list">
              {snapshot.commandLogs.slice(0, 5).map(log => (
                <div key={log.id} className="director-feed-item">
                  <span className="director-mem-tag">{log.tier}</span>
                  <div>
                    <strong>{log.normalizedText}</strong>
                    <div style={{ fontSize: 12, color: 'var(--muted)' }}>{log.summary}</div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>

        <section className="director-panel">
          <div className="director-panel-head">
            <h3>OBS 切镜与公开实况舞台（白名单零密钥）</h3>
            <span className={`director-model-chip ${snapshot.obs.available ? 'ok' : 'off'}`}>
              {snapshot.obs.available ? 'obs-cli 已就绪' : '本地舞台模式（无 obs-cli）'}
            </span>
          </div>

          <div className="addon-quick-row">
            {snapshot.scenes.map(scene => (
              <button
                key={scene.id}
                type="button"
                className={snapshot.obs.activeSceneId === scene.id ? 'director-btn-primary' : 'director-btn-ghost'}
                disabled={busy}
                onClick={() => void handleSwitchScene(scene.id)}
              >
                {scene.label}
              </button>
            ))}
          </div>

          <div className="addon-public-stage">
            <div className="director-node-head">
              <strong>当前公开镜头：{snapshot.publicStage.activeSceneLabel}</strong>
              <span className="director-badge">{snapshot.publicStage.runStatus}</span>
            </div>
            <div style={{ fontSize: 12 }}>
              展示项目：<b>{snapshot.publicStage.projectName}</b> · 流程：{snapshot.publicStage.flowTitle}
            </div>
            <div className="director-model-strip">
              {snapshot.publicStage.nodes.map((n, idx) => (
                <span key={idx} className={`director-badge ${n.status}`}>
                  {n.title}
                </span>
              ))}
            </div>
          </div>

          <hr className="asset-divider" />
          <div className="director-panel-head">
            <h3>只读弹幕建议草稿箱（需主播确认才入研发）</h3>
            <span className="director-count-pill">{snapshot.suggestionDrafts.filter(d => d.status === 'pending').length} 条待审核</span>
          </div>

          <div className="director-mem-row">
            <input placeholder="观众昵称" value={danmakuNick} onChange={e => setDanmakuNick(e.target.value)} />
            <input
              placeholder="输入观众弹幕建议（支持测试提示词注入拦截）"
              value={danmakuText}
              onChange={e => setDanmakuText(e.target.value)}
            />
            <button type="button" className="director-btn-ghost" disabled={busy || !danmakuText.trim()} onClick={() => void handleIngestDanmaku()}>
              模拟入箱
            </button>
          </div>

          <div className="asset-card-list">
            {snapshot.suggestionDrafts.length === 0 ? (
              <div className="director-empty-hint">暂无待处理弹幕建议。外部弹幕绝不会直接改 Flow 或触发写代码。</div>
            ) : (
              snapshot.suggestionDrafts.slice(0, 6).map(draft => (
                <div key={draft.id} className="asset-card">
                  <div className="director-node-head">
                    <strong>
                      {draft.nickname} · <span className="director-mem-tag">{draft.kind}</span>
                      {draft.injectionFlagged && <span className="director-badge blocked">疑似注入已隔离</span>}
                    </strong>
                    <span style={{ fontSize: 11, color: 'var(--muted)' }}>{draft.status}</span>
                  </div>
                  <div style={{ fontSize: 12 }}>{draft.sanitizedText}</div>
                  {draft.status === 'pending' && (
                    <div className="director-gate-actions">
                      <button
                        type="button"
                        className="director-btn-success"
                        disabled={busy}
                        onClick={() => void handleAdoptDraft(draft.id, draft.injectionFlagged)}
                      >
                        {draft.injectionFlagged ? '二次确认采纳给主 Agent' : '采纳给主 Agent 改图'}
                      </button>
                      <button type="button" className="director-btn-ghost" disabled={busy} onClick={() => void handleDismissDraft(draft.id)}>
                        忽略
                      </button>
                    </div>
                  )}
                </div>
              ))
            )}
          </div>
        </section>
      </div>
    </div>
  );
}
