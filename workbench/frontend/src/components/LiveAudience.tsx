import { useEffect, useState } from 'react';
import { studioApi } from '../api';
import type { LiveAudienceState } from '../../../shared/live-interaction';

/** This window only fetches the public projection; it never mounts the host controls. */
export function LiveAudience() {
  const [state, setState] = useState<LiveAudienceState | null>(null);
  const [connected, setConnected] = useState(false);
  useEffect(() => {
    document.title = 'Jws 直播字幕';
    let stopped = false, timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try { const next = await studioApi.liveAudience(); if (!stopped) { setState(next); setConnected(true); } }
      catch { if (!stopped) setConnected(false); }
      if (!stopped) timer = setTimeout(() => { void poll(); }, 800);
    };
    void poll(); return () => { stopped = true; clearTimeout(timer); };
  }, []);
  return <main className="live-audience-stage">
    <header><span className="live-audience-brand">Jws Studio</span><span>{connected && state?.enabled ? 'AI 共创直播' : connected ? '互动暂停' : '正在连接'}</span></header>
    <div className="live-audience-topic"><p>{state?.projectName ?? '研发直播'}</p><h1>{state?.topic ?? '正在同步直播内容'}</h1></div>
    {state?.publication && state.enabled ? <section className="live-audience-caption" key={state.publication.id} aria-live="polite"><p><b>{state.publication.nickname}</b><span>{state.publication.question}</span></p><div>{state.publication.answer}</div></section> : <p className="live-audience-waiting">{connected && state?.enabled ? '观众提问 · AI 实时回应' : '稍后继续互动'}</p>}
  </main>;
}
