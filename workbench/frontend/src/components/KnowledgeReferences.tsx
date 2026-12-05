import { useState } from 'react';
import { hubApi } from '../api';
import type { BrainCitation, BrainEntry, HubItem } from '../types';

async function contentHash(text: string): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(bytes)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

export function KnowledgeReferences({ citations }: { citations: BrainCitation[] }) {
  return <div style={{ display: 'grid', gap: 10 }}>{citations.map(citation => <KnowledgeReference key={citation.entryId + ':' + citation.contentHash} citation={citation} />)}</div>;
}

function KnowledgeReference({ citation }: { citation: BrainCitation }) {
  const [entry, setEntry] = useState<BrainEntry | null>(null);
  const [changed, setChanged] = useState(false);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const showSource = async () => {
    if (open) { setOpen(false); return; }
    setBusy(true); setError('');
    try {
      const source = await hubApi.brainEntry(citation.entryId);
      setEntry(source); setChanged(await contentHash(source.content) !== citation.contentHash); setOpen(true);
    } catch (error) { setError(error instanceof Error ? error.message : '读取知识原文失败'); }
    finally { setBusy(false); }
  };
  const scope = citation.scopeType === 'global' ? '共同记忆' : citation.scopeType === 'project' ? '项目：' + citation.scopeId : '领域：' + citation.scopeId;
  return <div className="hmr-row">
    <b>{citation.title}</b>
    <div style={{ fontSize: 12, color: 'var(--muted)' }}>{scope}</div>
    <blockquote style={{ margin: '8px 0', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{citation.quote}</blockquote>
    <button type="button" className="btn-outline" disabled={busy} onClick={() => void showSource()}>{busy ? '正在读取…' : open ? '收起知识原文' : '查看知识原文'}</button>
    {citation.sourceRefs.length > 0 && <details style={{ marginTop: 6, fontSize: 12, color: 'var(--muted)' }}>
      <summary>来源位置（{citation.sourceRefs.length}）</summary>
      {citation.sourceRefs.map((ref, i) => <div key={i} style={{ overflowWrap: 'anywhere' }}>{ref.path}</div>)}
    </details>}
    {error && <p role="alert" className="crypto-banner error">{error}</p>}
    {open && entry && <div style={{ marginTop: 8 }}>
      {changed && <p className="crypto-banner warn">知识原文已更新。上方保留引用时的片段，下方显示当前版本；请重新整理引用。</p>}
      <h4>{entry.title}</h4>
      <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', maxHeight: 320, overflowY: 'auto', fontSize: 13 }}>{entry.content}</pre>
    </div>}
  </div>;
}

export function CollectedSourceButton({ itemId }: { itemId: string }) {
  const [item, setItem] = useState<HubItem | null>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const showSource = async () => {
    if (open) { setOpen(false); return; }
    setBusy(true); setError('');
    try { setItem(await hubApi.itemSource(itemId)); setOpen(true); }
    catch (error) { setError(error instanceof Error ? error.message : '读取采集原文失败'); }
    finally { setBusy(false); }
  };
  return <div style={{ marginTop: 6 }}>
    <button type="button" className="btn-outline" disabled={busy} onClick={() => void showSource()}>{busy ? '正在读取…' : open ? '收起采集原文' : '查看采集原文'}</button>
    {error && <p role="alert" className="crypto-banner error">{error}</p>}
    {open && item && <div><h4>{item.title || '采集原文'}</h4><pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', maxHeight: 320, overflowY: 'auto', fontSize: 13 }}>{item.text}</pre></div>}
  </div>;
}
