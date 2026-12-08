import { useEffect, useState } from 'react';
import { hubApi, studioApi } from '../api';
import { CollectedSourceButton, KnowledgeReferences } from './KnowledgeReferences';
import { PluginManagerPanel } from './PluginManagerPanel';
import { DshPluginPanel } from './DshPluginPanel';
import type {
  HubAssistantOverview,
  HubItem,
  HubMobilePair,
  HubMobileStatus,
  HubTask,
  OrchestratedRun,
  PipelineThread,
  ReferencedHubItem,
  ToolAvailability,
  WorkDetailResponse,
  WorkOverviewResponse,
} from '../types';

function fmtTime(ts: number | null | undefined): string {
  if (!ts) return '—';
  return new Date(ts).toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

function defaultDueInput(): string {
  const dt = new Date(Date.now() + 3_600_000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())}T${pad(dt.getHours())}:${pad(dt.getMinutes())}`;
}

function dateInputInZone(timestamp: number, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(timestamp);
  const fields = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return `${fields.year}-${fields.month}-${fields.day}T${fields.hour}:${fields.minute}`;
}

export function InboxView({
  onCiteToThread,
  onDispatchPipeline,
}: {
  onCiteToThread: (item: ReferencedHubItem) => void;
  onDispatchPipeline: (item: ReferencedHubItem) => void;
}) {
  const [items, setItems] = useState<HubItem[]>([]);
  const [total, setTotal] = useState(0);
  const [q, setQ] = useState('');
  const [kindFilter, setKindFilter] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [statusMsg, setStatusMsg] = useState<string | null>(null);

  const load = async (query = q, kind = kindFilter) => {
    try {
      const res = await hubApi.listItems({
        q: query.trim() || undefined,
        kind: kind || undefined,
        limit: 100,
        offset: 0,
      });
      setItems(res.items);
      setTotal(res.total);
      setSelectedId(prev => (prev && res.items.some(i => i.id === prev) ? prev : res.items[0]?.id ?? null));
      setStatusMsg(null);
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : '读取收集箱失败');
    }
  };

  useEffect(() => {
    void load('', '');
  }, []);

  const active = items.find(i => i.id === selectedId) ?? items[0] ?? null;

  const toRef = (item: HubItem): ReferencedHubItem => ({
    id: item.id,
    title: item.ai?.title || item.title || '收集记录',
    summary: item.ai?.summary || item.text,
    app: item.app,
    source: item.source,
  });

  const handleSave = async () => {
    if (!body.trim()) return;
    setStatusMsg(null);
    try {
      await hubApi.createItem({ title: title.trim() || '工作台记录', text: body.trim() });
      setTitle('');
      setBody('');
      setAdding(false);
      await load(q, kindFilter);
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : '保存失败');
    }
  };

  return (
    <section className="page-shell">
      <div className="page-header">
        <div>
          <h1>收集箱</h1>
          <p>{total} 条资料 · 选择记录查看内容或引用到会话</p>
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <button type="button" className="btn-outline" onClick={() => void load(q, kindFilter)}>刷新</button>
          <button type="button" className="btn-primary" onClick={() => setAdding(v => !v)}>
            {adding ? '取消新建' : '+ 新增记录'}
          </button>
        </div>
      </div>

      {adding && (
        <div style={{ padding: '12px 20px', borderBottom: '1px solid var(--line-soft)', display: 'flex', gap: 10, flexDirection: 'column' }}>
          <input className="input-box" placeholder="标题（可选）" value={title} onChange={e => setTitle(e.target.value)} />
          <textarea className="textarea-box" rows={3} placeholder="输入或粘贴文字、链接或原始信息…" value={body} onChange={e => setBody(e.target.value)} />
          <div style={{ display: 'flex', gap: 8 }}>
            <button type="button" className="btn-primary" onClick={() => void handleSave()}>保存到收集箱</button>
          </div>
        </div>
      )}

      {statusMsg && <div className="crypto-banner error" style={{ margin: '8px 20px 0' }}>{statusMsg}</div>}

      <div className="split-pane">
        <div className="split-list">
          <div className="split-search-bar" style={{ flexDirection: 'column', gap: 6 }}>
            <div style={{ display: 'flex', gap: 6 }}>
              <input
                className="input-box"
                placeholder="搜索标题、摘要或正文…"
                value={q}
                onChange={e => setQ(e.target.value)}
                onKeyDown={e => { if (e.key === 'Enter') void load(q, kindFilter); }}
              />
              <button type="button" className="btn-outline" onClick={() => void load(q, kindFilter)}>搜索</button>
            </div>
            <select
              className="select-mini"
              value={kindFilter}
              onChange={e => {
                setKindFilter(e.target.value);
                void load(q, e.target.value);
              }}
            >
              <option value="">全部类型</option>
              <option value="notification">通知与告警</option>
              <option value="text">文字记录</option>
              <option value="image">屏幕截图</option>
              <option value="url">链接</option>
              <option value="clipboard">剪贴板</option>
              <option value="note">工作台记录</option>
            </select>
          </div>
          <div className="split-items">
            {items.map(item => (
              <button
                key={item.id}
                type="button"
                className={`item-card${active?.id === item.id ? ' active' : ''}`}
                onClick={() => setSelectedId(item.id)}
              >
                <span className="item-card-title">{item.ai?.title || item.title || item.text.slice(0, 36) || '未命名资料'}</span>
                <span className="item-card-meta">
                  {item.app || item.source} · {item.ai?.category ?? item.kind} · {fmtTime(item.createdAt)}
                </span>
              </button>
            ))}
          </div>
        </div>

        <div className="split-detail">
          {!active ? (
            <div style={{ color: 'var(--muted)' }}>暂无资料</div>
          ) : (
            <>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 12 }}>
                <div>
                  <h2 style={{ fontSize: 16, fontWeight: 600 }}>{active.ai?.title || active.title || '未命名资料'}</h2>
                  <p style={{ fontSize: 13, color: 'var(--muted)', marginTop: 4 }}>
                    {active.source} · {active.app ?? active.kind} · {fmtTime(active.createdAt)} · 状态：{active.status}
                  </p>
                </div>
                <div style={{ display: 'flex', gap: 8, flexShrink: 0, flexWrap: 'wrap' }}>
                  {active.status === 'failed' && (
                    <button
                      type="button"
                      className="btn-outline"
                      onClick={() => void hubApi.retryItem(active.id).then(() => load(q, kindFilter))}
                    >
                      重试整理
                    </button>
                  )}
                  <button type="button" className="btn-outline" onClick={() => onCiteToThread(toRef(active))}>
                    引用到当前对话
                  </button>
                  <button type="button" className="btn-primary" onClick={() => onDispatchPipeline(toRef(active))}>
                    在研发会话中处理
                  </button>
                </div>
              </div>

              {active.ai && (
                <div className="card-panel">
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <h3>智能整理 ({active.ai.category})</h3>
                    <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                      {active.ai.tags.map(t => <span key={t} className="badge-soft">{t}</span>)}
                    </div>
                  </div>
                  <div style={{ whiteSpace: 'pre-wrap' }}>{active.ai.summary}</div>
                  {active.ai.actions.length > 0 && (
                    <ul style={{ paddingLeft: 18, fontSize: 13, color: 'var(--ink-2)' }}>
                      {active.ai.actions.map((a, i) => <li key={i}>{a}</li>)}
                    </ul>
                  )}
                </div>
              )}

              {active.error && <div className="crypto-banner warn">整理说明：{active.error}</div>}

              {active.image && (
                <div className="card-panel">
                  <h3>采集截图</h3>
                  <img
                    src={`/api/hub/${active.image}`}
                    alt={active.title || '采集图片'}
                    style={{ maxWidth: '100%', maxHeight: 420, objectFit: 'contain', borderRadius: 6 }}
                  />
                </div>
              )}

              <div className="card-panel">
                <h3>原始记录</h3>
                {active.url && (
                  <a href={active.url} target="_blank" rel="noreferrer" className="link-btn">
                    {active.url}
                  </a>
                )}
                <div style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word', color: 'var(--ink-2)' }}>{active.text}</div>
              </div>
            </>
          )}
        </div>
      </div>
    </section>
  );
}

const MATTER_STATUS_LABEL: Record<string, string> = {
  open: '进行中',
  review: '待确认',
  waiting: '等待对方',
  done: '已完成',
  cancelled: '已取消',
};

const MATTER_KIND_LABEL: Record<string, string> = {
  commitment: '承诺',
  request: '请求',
  meeting: '会议',
  pickup: '取件',
  todo: '待办',
};

export function MattersView({ onOpenCountChange }: { onOpenCountChange?: (count: number) => void }) {
  const [tasks, setTasks] = useState<HubTask[]>([]);
  const [overview, setOverview] = useState<HubAssistantOverview | null>(null);
  const [statusFilter, setStatusFilter] = useState<'active' | 'review' | 'done'>('active');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [newTitle, setNewTitle] = useState('');
  const [newDue, setNewDue] = useState(defaultDueInput);
  const [newFrequency, setNewFrequency] = useState<'none' | 'daily' | 'weekly' | 'monthly'>('none');
  const [newInterval, setNewInterval] = useState(1);
  const [waitingFor, setWaitingFor] = useState('');
  const [waitingOn, setWaitingOn] = useState('');
  const [nextCheck, setNextCheck] = useState(defaultDueInput);
  const [rescheduleDue, setRescheduleDue] = useState('');
  const [draftText, setDraftText] = useState('');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = async () => {
    try {
      const [listRes, ovRes] = await Promise.all([hubApi.listTasks(), hubApi.assistantOverview()]);
      setTasks(listRes.tasks);
      setOverview(ovRes);
      onOpenCountChange?.(ovRes.summary?.open ?? 0);
      setErrorMsg(null);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '读取事项失败');
    }
  };

  useEffect(() => {
    void load();
  }, []);

  const visibleTasks = tasks.filter(t => {
    if (statusFilter === 'active') return t.status === 'open' || t.status === 'waiting';
    if (statusFilter === 'review') return t.status === 'review';
    return t.status === 'done' || t.status === 'cancelled';
  });

  const active = visibleTasks.find(t => t.id === selectedId) ?? visibleTasks[0] ?? null;

  useEffect(() => {
    setDraftText(active?.preparation?.draft ?? '');
    setWaitingFor(active?.followUp?.waitingFor ?? active?.person ?? '');
    setWaitingOn(active?.followUp?.waitingOn ?? active?.title ?? '');
    const next = active?.followUp?.nextCheckAt;
    setNextCheck(next ? dateInputInZone(next, Intl.DateTimeFormat().resolvedOptions().timeZone) : defaultDueInput());
    setRescheduleDue(active?.dueAt ? dateInputInZone(active.dueAt, overview?.timeZone ?? 'Asia/Shanghai') : '');
  }, [active?.id, active?.revision]);

  const act = async (action: string, extra: Record<string, unknown> = {}) => {
    if (!active) return;
    setBusy(true);
    setErrorMsg(null);
    try {
      await hubApi.actTask(active.id, { action, revision: active.revision, ...extra });
      await load();
    } catch (err) {
      await load();
      setErrorMsg(err instanceof Error ? err.message : '操作失败');
    } finally {
      setBusy(false);
    }
  };

  const handleCreate = async () => {
    const trimmed = newTitle.trim();
    if (!trimmed) return;
    const dueMs = new Date(newDue).getTime();
    if (!Number.isFinite(dueMs) || dueMs <= Date.now()) {
      setErrorMsg('请选择未来的提醒时间');
      return;
    }
    setBusy(true);
    setErrorMsg(null);
    try {
      const created = await hubApi.createTask({ title: trimmed, dueAt: dueMs,
        ...(newFrequency !== 'none' ? { recurrence: { frequency: newFrequency, interval: newInterval } } : {}) });
      setNewTitle('');
      setNewDue(defaultDueInput());
      setNewFrequency('none');
      setNewInterval(1);
      setStatusFilter('active');
      setSelectedId(created.id);
      await load();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '新建提醒失败');
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="page-shell">
      <div className="page-header">
        <div>
          <h1>事项</h1>
          <p>{overview?.briefing || '工作承诺、待办、日程提醒、草稿与原文依据'}</p>
        </div>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          {overview && (
            <span className="badge-soft">
              进行中 {overview.summary.open} · 待确认 {overview.summary.review} · 今日完成 {overview.summary.completedToday}
            </span>
          )}
          <button
            type="button"
            className="btn-outline"
            disabled={busy}
            onClick={() => void hubApi.checkReminders().then(load)}
          >
            检查到期提醒
          </button>
        </div>
      </div>

      <div style={{ padding: '10px 20px', borderBottom: '1px solid var(--line-soft)', display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        <input
          className="input-box"
          style={{ flex: 1, minWidth: 220 }}
          placeholder="记下要跟进或提醒的事项…"
          aria-label="事项内容"
          maxLength={200}
          value={newTitle}
          onChange={e => setNewTitle(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter') void handleCreate(); }}
        />
        <input
          type="datetime-local"
          className="input-box"
          style={{ width: 210 }}
          value={newDue}
          aria-label="首次提醒时间（本机时间）"
          onChange={e => setNewDue(e.target.value)}
        />
        <select className="input-box" style={{ width: 140 }} aria-label="重复频率" value={newFrequency} onChange={e => { setNewFrequency(e.target.value as typeof newFrequency); setNewInterval(1); }}>
          <option value="none">仅一次</option>
          <option value="daily">按天重复</option>
          <option value="weekly">按周重复</option>
          <option value="monthly">按月重复</option>
        </select>
        {newFrequency !== 'none' && <label style={{ display: 'flex', gap: 6, alignItems: 'center', fontSize: 13 }}>
          每 <input type="number" className="input-box" aria-label="周期间隔" style={{ width: 72 }} min={1}
            max={{ daily: 365, weekly: 52, monthly: 120 }[newFrequency]} value={newInterval} onChange={e => setNewInterval(Number(e.target.value))} />
          {{ daily: '天', weekly: '周', monthly: '月' }[newFrequency]}
          <span style={{ color: 'var(--muted)' }}>按 {overview?.timeZone ?? 'Asia/Shanghai'} 重复</span>
        </label>}
        <button type="button" className="btn-primary" disabled={busy || !newTitle.trim()} onClick={() => void handleCreate()}>
          新增提醒事项
        </button>
      </div>

      {errorMsg && <div className="crypto-banner error" style={{ margin: '8px 20px 0' }}>{errorMsg}</div>}
      {(overview?.error || overview?.reminderError) && (
        <div className="crypto-banner warn" style={{ margin: '8px 20px 0' }}>
          {overview.error || overview.reminderError}
        </div>
      )}

      <div className="split-pane">
        <div className="split-list">
          <div className="split-search-bar">
            {(['active', 'review', 'done'] as const).map(st => (
              <button
                key={st}
                type="button"
                className={`file-pill${statusFilter === st ? ' active' : ''}`}
                onClick={() => setStatusFilter(st)}
              >
                {st === 'active' ? '进行中' : st === 'review' ? '待确认' : '已结束'}
              </button>
            ))}
          </div>
          <div className="split-items">
            {visibleTasks.map(t => (
              <button
                key={t.id}
                type="button"
                className={`item-card${active?.id === t.id ? ' active' : ''}`}
                onClick={() => setSelectedId(t.id)}
              >
                <span className="item-card-title">{t.title}</span>
                <span className="item-card-meta">
                  {MATTER_STATUS_LABEL[t.status] ?? t.status} · {t.followUp?.waitingFor || t.person || t.project || MATTER_KIND_LABEL[t.kind] || t.kind} · {fmtTime(t.status === 'waiting' ? t.remindAt : t.dueAt ?? t.createdAt)}
                  {t.recurrence ? ' · 周期' : ''}
                </span>
              </button>
            ))}
          </div>
        </div>

        <div className="split-detail">
          {!active ? (
            <div className="card-panel">
              <h3>今日简报</h3>
              <div style={{ whiteSpace: 'pre-wrap', color: 'var(--ink-2)' }}>{overview?.briefing || '当前分类为空'}</div>
            </div>
          ) : (
            <>
              <div>
                <h2 style={{ fontSize: 16, fontWeight: 600 }}>{active.title}</h2>
                <p style={{ fontSize: 13, color: 'var(--muted)', marginTop: 4 }}>
                  {MATTER_STATUS_LABEL[active.status] ?? active.status} · {MATTER_KIND_LABEL[active.kind] ?? active.kind}
                  {active.person ? ` · 相关人：${active.person}` : ''}
                  {active.project ? ` · 项目：${active.project}` : ''}
                  {active.remindAt ? ` · 提醒：${fmtTime(active.remindAt)}` : ''}
                </p>
                {active.reason && <p style={{ fontSize: 13, color: 'var(--ink-2)', marginTop: 6 }}>{active.reason}</p>}
                <div style={{ display: 'flex', gap: 8, marginTop: 10, flexWrap: 'wrap' }}>
                  {active.status === 'review' && (
                    <button type="button" className="btn-primary" disabled={busy} onClick={() => void act('confirm')}>
                      确认接下
                    </button>
                  )}
                  {(active.status === 'open' || active.status === 'waiting') && (
                    <>
                      <button type="button" className="btn-green" disabled={busy} onClick={() => void act('done')}>
                        {active.recurrence ? '完成本次' : '标记完成'}
                      </button>
                      <button
                        type="button"
                        className="btn-outline"
                        disabled={busy}
                        onClick={() => void act('snooze', { remindAt: Math.max(Date.now(), active.remindAt ?? 0) + 3_600_000 })}
                      >
                        延后一小时
                      </button>
                    </>
                  )}
                  {(active.status === 'done' || active.status === 'cancelled') ? (
                    <button type="button" className="btn-outline" disabled={busy || Boolean(active.recurrence && tasks.some(t => t.recurrence?.seriesId === active.recurrence?.seriesId && t.recurrence!.index > active.recurrence!.index))} onClick={() => void act('reopen')}>
                      重新打开
                    </button>
                  ) : (
                    <button type="button" className="btn-danger" disabled={busy} onClick={() => void act(active.recurrence && active.recurrenceSeries?.stoppedAt === null ? 'skip' : 'cancel')}>
                      {active.recurrence ? active.recurrenceSeries?.stoppedAt === null ? '跳过本次' : '取消本次' : '取消事项'}
                    </button>
                  )}
                </div>
              </div>

              {active.recurrenceSeries && <div className="card-panel">
                <h3>周期安排</h3>
                <p style={{ fontSize: 13, color: 'var(--ink-2)' }}>每 {active.recurrenceSeries.interval} {{ daily: '天', weekly: '周', monthly: '月' }[active.recurrenceSeries.frequency]} · 第 {(active.recurrence?.index ?? 0) + 1} 期 · {active.recurrenceSeries.timeZone}</p>
                <p style={{ fontSize: 13, color: 'var(--muted)' }}>{active.recurrenceSeries.stoppedAt === null
                  ? '完成或跳过本次后，生成一个未来事项。过期周期会跳过；月末按当月最后一天安排。'
                  : '已停止以后重复。尚未结束的当前事项仍可继续处理。'}</p>
                <button type="button" className="btn-outline" disabled={busy || active.recurrenceSeries.stoppedAt !== null} onClick={() => void act('stop-series')}>停止以后重复</button>
              </div>}

              {(active.status === 'open' || active.status === 'waiting') && <div className="card-panel">
                <h3>等待与跟进</h3>
                <label>等谁<input className="input-box" value={waitingFor} maxLength={200} placeholder="例如：王工" onChange={e => setWaitingFor(e.target.value)} /></label>
                <label>等什么<input className="input-box" value={waitingOn} maxLength={200} placeholder="例如：确认报价" onChange={e => setWaitingOn(e.target.value)} /></label>
                <label>下次跟进（本机时间）<input type="datetime-local" className="input-box" value={nextCheck} onChange={e => setNextCheck(e.target.value)} /></label>
                <button type="button" className="btn-outline" disabled={busy || !waitingFor.trim() || !waitingOn.trim() || !nextCheck} onClick={() => {
                  const nextCheckAt = new Date(nextCheck).getTime();
                  if (!Number.isFinite(nextCheckAt) || nextCheckAt <= Date.now()) { setErrorMsg('请选择未来的跟进时间'); return; }
                  void act('wait', { waitingFor, waitingOn, nextCheckAt });
                }}>保存等待安排</button>
                <p style={{ fontSize: 13, color: 'var(--muted)' }}>到点提醒你跟进；收到相关记录后仍由你确认是否办完。</p>
                {active.status === 'waiting' && <button type="button" className="btn-outline" disabled={busy} onClick={() => void act('confirm')}>恢复自己推进</button>}
              </div>}

              {!['done', 'cancelled'].includes(active.status) && <div className="card-panel">
                <h3>调整{active.recurrence ? '本次' : '截止'}时间</h3>
                <label>截止时间（{overview?.timeZone ?? 'Asia/Shanghai'}）<input type="datetime-local" className="input-box" value={rescheduleDue} onChange={e => setRescheduleDue(e.target.value)} /></label>
                <button type="button" className="btn-outline" disabled={busy || !rescheduleDue} onClick={() => void act('reschedule', { localDue: rescheduleDue })}>保存时间</button>
                {active.recurrence && <p style={{ fontSize: 13, color: 'var(--muted)' }}>只调整本次，以后仍按首次设定的日期重复。</p>}
              </div>}

              {active.evidence.length > 0 && (
                <div className="card-panel">
                  <h3>来源证据 ({active.evidence.length})</h3>
                  {active.evidence.map((ev, i) => (
                    <div key={`${ev.itemId}-${i}`} className="hmr-row">
                      <div style={{ whiteSpace: 'pre-wrap', color: 'var(--ink-2)', fontSize: 13 }}>{ev.quote}</div>
                      <div style={{ fontSize: 13, color: 'var(--muted)' }}>记录时间：{fmtTime(ev.createdAt)}</div>
                      <CollectedSourceButton itemId={ev.itemId} />
                    </div>
                  ))}
                </div>
              )}

              <div className="card-panel">
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <h3>准备材料与草稿</h3>
                  <button type="button" className="btn-outline" disabled={busy} onClick={() => void act('prepare')}>
                    整理资料与引用
                  </button>
                </div>
                {active.preparation?.materials?.map((m, i) => (
                  <div key={`${m.itemId}-${i}`} className="hmr-row">
                    <b>{m.title}</b>
                    <div style={{ fontSize: 13, color: 'var(--ink-2)' }}>{m.excerpt}</div>
                    <div style={{ fontSize: 13, color: 'var(--muted)' }}>{m.reason}</div>
                    <CollectedSourceButton itemId={m.itemId} />
                  </div>
                ))}
                {active.preparation?.knowledge && <p role="status" style={{ fontSize: 13, color: active.preparation.knowledge.state === 'unavailable' ? 'var(--amber)' : 'var(--muted)' }}>{active.preparation.knowledge.message}</p>}
                {active.preparation?.citations?.length ? <KnowledgeReferences citations={active.preparation.citations} /> : null}
                {active.preparation?.notice && <p className="crypto-banner warn">{active.preparation.notice}</p>}
                <textarea
                  className="textarea-box"
                  rows={5}
                  value={draftText}
                  placeholder="草稿内容（保存于本机，不自动发送）…"
                  onChange={e => setDraftText(e.target.value)}
                />
                <div style={{ display: 'flex', gap: 8 }}>
                  <button
                    type="button"
                    className="btn-outline"
                    disabled={busy || !draftText.trim()}
                    onClick={() => void act('save-draft', { draft: draftText })}
                  >
                    保存草稿
                  </button>
                  {active.preparation?.nextSteps?.length ? (
                    <span style={{ fontSize: 13, color: 'var(--muted)' }}>
                      下一步：{active.preparation.nextSteps.join('；')}
                    </span>
                  ) : null}
                </div>
              </div>
              <div className="card-panel">
                <h3>过程记录</h3>
                {active.history.slice(-10).reverse().map(event => <div key={event.id} className="hmr-row">
                  <span style={{ color: 'var(--muted)', fontSize: 13 }}>{fmtTime(event.at)} · </span>{event.text}
                </div>)}
              </div>
            </>
          )}
        </div>
      </div>
    </section>
  );
}

export function WorkView({
  activeCwd,
  activeProjectId,
  studioThreads = [],
  onOpenStudioThread,
  onStartBlankLive,
}: {
  activeCwd?: string;
  activeProjectId?: string | null;
  studioThreads?: PipelineThread[];
  onOpenStudioThread?: (threadId: string) => void;
  onStartBlankLive?: (prompt: string) => Promise<void>;
} = {}) {
  const [runs, setRuns] = useState<OrchestratedRun[]>([]);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [collabEngine, setCollabEngine] = useState<'ai' | 'rules'>('ai');
  const [overview, setOverview] = useState<WorkOverviewResponse | null>(null);
  const [memories, setMemories] = useState<{
    people: Array<{ name: string; tasks: number; open: number }>;
    projects: Array<{ name: string; tasks: number; open: number }>;
  } | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<WorkDetailResponse | null>(null);
  const [artifactContent, setArtifactContent] = useState<{ title: string; content: string } | null>(null);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const load = async () => {
    const results = await Promise.allSettled([
      studioApi.listOrchestrations(),
      hubApi.workOverview(),
      hubApi.memories(),
    ]);

    if (results[0].status === 'fulfilled') {
      const nextRuns = results[0].value.runs;
      setRuns(nextRuns);
      setSelectedRunId(prev => (prev && nextRuns.some(r => r.id === prev) ? prev : nextRuns[0]?.id ?? null));
    }
    if (results[1].status === 'fulfilled') {
      const workRes = results[1].value;
      setOverview(workRes);
      const nextId = selectedId && workRes.roots.some(r => r.id === selectedId)
        ? selectedId
        : workRes.roots[0]?.id ?? null;
      setSelectedId(nextId);
      if (nextId) {
        try { setDetail(await hubApi.workDetail(nextId)); } catch { setDetail(null); }
      } else {
        setDetail(null);
      }
    }
    if (results[2].status === 'fulfilled') {
      setMemories(results[2].value);
    }
    setErrorMsg(null);
  };

  useEffect(() => {
    void load();
    const timer = setInterval(() => { void load(); }, 4000);
    return () => clearInterval(timer);
  }, []);

  const selectRoot = async (id: string) => {
    setSelectedId(id);
    setArtifactContent(null);
    try {
      setDetail(await hubApi.workDetail(id));
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '读取协作详情失败');
    }
  };

  const handleSubmit = async () => {
    const goal = text.trim();
    if (!goal || busy) return;
    setBusy(true);
    setErrorMsg(null);
    try {
      if (collabEngine === 'ai') {
        const created = await studioApi.startOrchestration({
          text: goal,
          cwd: activeCwd,
          projectId: activeProjectId ?? undefined,
          mode: 'pipeline',
        });
        setText('');
        setSelectedRunId(created.id);
      } else {
        const created = await hubApi.workCreate({ text: goal });
        setText('');
        setSelectedId(created.id);
      }
      await load();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '发起协作失败');
    } finally {
      setBusy(false);
    }
  };

  const selectedRun = runs.find(r => r.id === selectedRunId) ?? runs[0] ?? null;
  const recentAutoThreads = studioThreads.filter(t => t.mode !== 'chat').slice(0, 8);

  return (
    <section className="page-shell">
      <div className="page-header">
        <div>
          <h1>协作</h1>
          <p>分派跨领域任务，跟踪执行与验收</p>
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <button
            type="button"
            className={collabEngine === 'ai' ? 'btn-primary' : 'btn-outline'}
            onClick={() => setCollabEngine('ai')}
          >
            AI 跨领域协作 ({runs.length})
          </button>
          <button
            type="button"
            className={collabEngine === 'rules' ? 'btn-primary' : 'btn-outline'}
            onClick={() => setCollabEngine('rules')}
          >
            事项规则协作 ({overview?.roots.length ?? 0})
          </button>
          <button type="button" className="btn-outline" onClick={() => void load()}>刷新</button>
        </div>
      </div>

      <div style={{ padding: '12px 20px', borderBottom: '1px solid var(--line-soft)', display: 'flex', flexDirection: 'column', gap: 10 }}>
        <div style={{ display: 'flex', gap: 8 }}>
          <input
            className="input-box"
            style={{ flex: 1 }}
            placeholder={
              collabEngine === 'ai'
                ? '输入复合需求（自动拆给 文档/代码/数据/研究/事项 领域并推进直到验收通过）…'
                : '输入个人事项交办（规则提取责任人、时间与回复草稿）…'
            }
            value={text}
            onChange={e => setText(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter') void handleSubmit(); }}
          />
          <button type="button" className="btn-primary" disabled={busy || !text.trim()} onClick={() => void handleSubmit()}>
            {busy ? '启动中…' : collabEngine === 'ai' ? '启动 AI 自动协作' : '分派规则协作'}
          </button>
        </div>
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
          <span style={{ fontSize: 13, color: 'var(--muted)' }}>一键场景：</span>
          <button
            type="button"
            className="file-pill"
            onClick={() => setText('把本周工作整理成 Markdown 文档，顺便优化工作台按钮样式并跑通前端构建检查')}
          >
            文档 + 代码复合协作
          </button>
          <button
            type="button"
            className="file-pill"
            onClick={() => setText('分析目前代码结构，修复潜在线索问题并把避坑教训写入知识大脑')}
          >
            代码审查 + 经验入脑
          </button>
          {onStartBlankLive && (
            <button
              type="button"
              className="btn-green"
              style={{ height: 26, fontSize: 13 }}
              onClick={() => void onStartBlankLive('从零生成一个可交互的个人数据看板页面（index.html），并保留清晰中文排版与按钮反馈')}
            >
              新建空白画布并直播自动推进
            </button>
          )}
        </div>
      </div>

      {errorMsg && <div className="crypto-banner error" style={{ margin: '8px 20px 0' }}>{errorMsg}</div>}

      {collabEngine === 'ai' ? (
        <div className="split-pane">
          <div className="split-list">
            <div className="split-items">
              <div style={{ padding: '6px 10px', fontSize: 13, fontWeight: 600, color: 'var(--muted)' }}>
                跨领域编排任务 ({runs.length})
              </div>
              {runs.length === 0 && (
                <div style={{ padding: '8px 12px', color: 'var(--muted)', fontSize: 13 }}>
                  暂无跨领域编排记录，可在上方输入一句话或点击「一键场景」直接发起。
                </div>
              )}
              {runs.map(run => (
                <button
                  key={run.id}
                  type="button"
                  className={`item-card${selectedRun?.id === run.id ? ' active' : ''}`}
                  onClick={() => setSelectedRunId(run.id)}
                >
                  <span className="item-card-title">{run.title}</span>
                  <span className="item-card-meta">
                    {run.status} · {run.steps.map(s => s.domainId).join(' → ')} · {fmtTime(run.updatedAt)}
                  </span>
                </button>
              ))}

              {recentAutoThreads.length > 0 && (
                <>
                  <div style={{ padding: '12px 10px 6px', fontSize: 13, fontWeight: 600, color: 'var(--muted)', borderTop: '1px solid var(--line-soft)', marginTop: 6 }}>
                    工作台自动化流水线 ({recentAutoThreads.length})
                  </div>
                  {recentAutoThreads.map(t => (
                    <button
                      key={t.id}
                      type="button"
                      className="item-card"
                      onClick={() => onOpenStudioThread?.(t.id)}
                    >
                      <span className="item-card-title">{t.title}</span>
                      <span className="item-card-meta">
                        {t.mode} · {t.status} · R{t.round} · 点此进工作台实况
                      </span>
                    </button>
                  ))}
                </>
              )}
            </div>
          </div>

          <div className="split-detail">
            {!selectedRun ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                <div className="card-panel">
                  <h3>开始一项协作</h3>
                  <p style={{ fontSize: 13, color: 'var(--muted)', marginTop: 6 }}>
                    在上方描述需求，协作会按领域拆分任务，并记录执行与验收进度。
                  </p>
                </div>
                {recentAutoThreads.length > 0 && (
                  <div className="card-panel">
                    <h3>最近的工作台自动协作记录</h3>
                    {recentAutoThreads.map(t => (
                      <div key={t.id} className="hmr-row" style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
                        <div>
                          <b>{t.title}</b>
                          <div style={{ fontSize: 13, color: 'var(--muted)' }}>{t.projectName} · {t.status} · 第 {t.round} 轮</div>
                        </div>
                        {onOpenStudioThread && (
                          <button type="button" className="btn-outline" onClick={() => onOpenStudioThread(t.id)}>
                            打开直播与详情
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            ) : (
              <>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10 }}>
                  <div>
                    <h2 style={{ fontSize: 16, fontWeight: 600, margin: 0 }}>{selectedRun.title}</h2>
                    <p style={{ fontSize: 13, color: 'var(--muted)', margin: '4px 0 0' }}>
                      状态：{selectedRun.status} · 工作目录：{selectedRun.cwd}
                    </p>
                  </div>
                </div>
                <div className="card-panel">
                  <h3>跨领域执行链 ({selectedRun.steps.length} 个角色节点)</h3>
                  {selectedRun.steps.map((st, idx) => (
                    <div key={st.id} className="hmr-row">
                      <div className="hmr-row-top">
                        <span><b>#{idx + 1} [{st.domainName} · {st.domainId}]</b></span>
                        <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                          <span className="badge-soft">{st.status}</span>
                          {st.threadId && onOpenStudioThread && (
                            <button type="button" className="btn-outline" style={{ height: 24, fontSize: 13 }} onClick={() => onOpenStudioThread(st.threadId!)}>
                              查看实时流水线
                            </button>
                          )}
                        </div>
                      </div>
                      {st.summary && <div style={{ fontSize: 13, color: 'var(--ink-2)' }}>{st.summary}</div>}
                      {st.error && <div style={{ fontSize: 13, color: 'var(--red)' }}>{st.error}</div>}
                    </div>
                  ))}
                </div>
              </>
            )}
          </div>
        </div>
      ) : (
        <div className="split-pane">
          <div className="split-list">
            <div className="split-items">
              {(overview?.roots ?? []).length === 0 ? (
                <div style={{ padding: 14, color: 'var(--muted)', fontSize: 13 }}>暂无个人事项规则协作任务，可在上方输入交办分派</div>
              ) : (
                overview!.roots.map(r => (
                  <button
                    key={r.id}
                    type="button"
                    className={`item-card${detail?.root.id === r.id ? ' active' : ''}`}
                    onClick={() => void selectRoot(r.id)}
                  >
                    <span className="item-card-title">{r.title}</span>
                    <span className="item-card-meta">
                      {r.status} · 子任务 {r.childCount} · 产物 {r.artifactCount} · {fmtTime(r.updatedAt)}
                    </span>
                  </button>
                ))
              )}
            </div>
            {memories && (memories.people.length > 0 || memories.projects.length > 0) && (
              <div style={{ padding: 10, borderTop: '1px solid var(--line-soft)', fontSize: 13 }}>
                <b>关联人与项目</b>
                <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap', marginTop: 6 }}>
                  {[...memories.people, ...memories.projects].map((m, i) => (
                    <span key={`${m.name}-${i}`} className="badge-soft">{m.name} ({m.open}/{m.tasks})</span>
                  ))}
                </div>
              </div>
            )}
          </div>

          <div className="split-detail">
            {!detail ? (
              <div style={{ color: 'var(--muted)' }}>选择一次协作查看角色分工、产物与待确认动作</div>
            ) : (
              <>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <div>
                    <h2 style={{ fontSize: 16, fontWeight: 600 }}>{detail.root.title}</h2>
                    <p style={{ fontSize: 13, color: 'var(--muted)' }}>状态：{detail.root.status} · {detail.root.goal}</p>
                  </div>
                  <div style={{ display: 'flex', gap: 6 }}>
                    {['queued', 'running', 'paused'].includes(detail.root.status) && (
                      <button
                        type="button"
                        className="btn-danger"
                        onClick={() => void hubApi.workAct(detail.root.id, { action: 'cancel' }).then(load)}
                      >
                        取消
                      </button>
                    )}
                    {['failed', 'cancelled'].includes(detail.root.status) && (
                      <button
                        type="button"
                        className="btn-outline"
                        onClick={() => void hubApi.workAct(detail.root.id, { action: 'retry' }).then(load)}
                      >
                        重试
                      </button>
                    )}
                  </div>
                </div>

                <div className="card-panel">
                  <h3>任务树 ({detail.tasks.length})</h3>
                  {detail.tasks.map(t => (
                    <div key={t.id} className="hmr-row">
                      <div className="hmr-row-top">
                        <span><b>[{t.role}]</b> {t.title}</span>
                        <span className="badge-soft">{t.status}</span>
                      </div>
                      {t.output?.summary && <div style={{ fontSize: 13, color: 'var(--ink-2)' }}>{t.output.summary}</div>}
                      {t.failure?.message && <div style={{ fontSize: 13, color: 'var(--red)' }}>{t.failure.message}</div>}
                    </div>
                  ))}
                </div>

                {detail.actions.length > 0 && (
                  <div className="card-panel">
                    <h3>待确认对外动作 ({detail.actions.length})</h3>
                    {detail.actions.map(a => (
                      <div key={a.id} className="hmr-row">
                        <div className="hmr-row-top">
                          <b>{a.title || a.target}</b>
                          <span className="badge-soft">{a.status}</span>
                        </div>
                        {a.body && <div style={{ fontSize: 13, whiteSpace: 'pre-wrap' }}>{a.body}</div>}
                        {a.status === 'pending' && (
                          <div style={{ display: 'flex', gap: 6 }}>
                            <button
                              type="button"
                              className="btn-primary"
                              onClick={() => void hubApi.workAct(detail.root.id, { action: 'confirm', actionId: a.id }).then(load)}
                            >
                              确认
                            </button>
                            <button
                              type="button"
                              className="btn-outline"
                              onClick={() => void hubApi.workAct(detail.root.id, { action: 'reject', actionId: a.id }).then(load)}
                            >
                              拒绝
                            </button>
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                )}

                {detail.artifacts.length > 0 && (
                  <div className="card-panel">
                    <h3>协作产物 ({detail.artifacts.length})</h3>
                    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                      {detail.artifacts.map(art => (
                        <button
                          key={art.id}
                          type="button"
                          className="file-pill"
                          onClick={() => void hubApi.workArtifact(detail.root.id, art.id).then(setArtifactContent)}
                        >
                          {art.title}
                        </button>
                      ))}
                    </div>
                    {artifactContent && (
                      <div className="hmr-row" style={{ whiteSpace: 'pre-wrap', fontSize: 13 }}>
                        <b>{artifactContent.title}</b>
                        <div>{artifactContent.content}</div>
                      </div>
                    )}
                  </div>
                )}
              </>
            )}
          </div>
        </div>
      )}
    </section>
  );
}

export function MobileView() {
  const [status, setStatus] = useState<HubMobileStatus | null>(null);
  const [endpoint, setEndpoint] = useState('');
  const [enabled, setEnabled] = useState(true);
  const [pair, setPair] = useState<HubMobilePair | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = async (syncForm = false) => {
    try {
      const res = await hubApi.mobileStatus();
      setStatus(res);
      if (syncForm) {
        setEndpoint(res.settings.endpoint || res.suggestedEndpoints[0] || '');
        setEnabled(res.settings.enabled);
      }
      setErrorMsg(null);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '读取手机提醒状态失败');
    }
  };

  useEffect(() => {
    void load(true);
  }, []);

  const saveSettings = async () => {
    setBusy(true);
    try {
      const res = await hubApi.mobileSettings({ enabled, endpoint });
      setStatus(res);
      setErrorMsg(null);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '保存设置失败');
    } finally {
      setBusy(false);
    }
  };

  const issuePair = async () => {
    setBusy(true);
    try {
      const res = await hubApi.mobileIssuePair(endpoint || undefined);
      setPair(res);
      await load(false);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '生成配对码失败');
    } finally {
      setBusy(false);
    }
  };

  const downloadPairFile = () => {
    if (!pair) return;
    const blob = new Blob([JSON.stringify(pair, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'JWS-phone-pairing.jwspair';
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  return (
    <section className="page-shell">
      <div className="page-header">
        <div>
          <h1>手机采集与提醒回执</h1>
          <p>加密长轮询推送币圈预警与临近事项；静默 {status?.quietHours.join(':00–') ?? '23:00–8'}:00</p>
        </div>
        <button type="button" className="btn-outline" onClick={() => void load(false)}>刷新</button>
      </div>

      <div className="crypto-scroll">
        {errorMsg && <div className="crypto-banner error" style={{ marginBottom: 12 }}>{errorMsg}</div>}
        <div className="settings-grid" style={{ padding: 0 }}>
          <div className="card-panel">
            <h3>连接与配对配置</h3>
            <label className="crypto-toggle">
              <input type="checkbox" checked={enabled} onChange={e => setEnabled(e.target.checked)} />
              启用手机提醒通道
            </label>
            <input
              className="input-box"
              placeholder="手机可访问的地址，如 https://你的公网域名 或 http://局域网IP:7788"
              value={endpoint}
              onChange={e => setEndpoint(e.target.value)}
            />
            {status?.suggestedEndpoints?.length ? (
              <div style={{ fontSize: 13, color: 'var(--muted)' }}>
                本机局域网候选：
                {status.suggestedEndpoints.map(ep => (
                  <button key={ep} type="button" className="link-btn" style={{ marginLeft: 6 }} onClick={() => setEndpoint(ep)}>
                    {ep}
                  </button>
                ))}
              </div>
            ) : null}
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <button type="button" className="btn-outline" disabled={busy} onClick={() => void saveSettings()}>
                保存配置
              </button>
              <button type="button" className="btn-primary" disabled={busy} onClick={() => void issuePair()}>
                生成配对码
              </button>
              <a className="btn-outline" href="/api/hub/mobile/android.apk" target="_blank" rel="noreferrer">
                下载安卓 APK
              </a>
            </div>
            {pair && (
              <div className="hmr-row mono" style={{ fontSize: 13 }}>
                <div>配对码：{pair.pairingCode}</div>
                <div style={{ wordBreak: 'break-all' }}>地址：{pair.endpoint}</div>
                <div style={{ fontSize: 13, color: 'var(--muted)' }}>有效期至：{fmtTime(pair.expiresAt)}</div>
                <button type="button" className="btn-outline" onClick={downloadPairFile}>
                  下载 .jwspair 配对文件
                </button>
              </div>
            )}
          </div>

          <div className="card-panel">
            <h3>已配对设备 ({status?.devices.filter(d => d.revokedAt === null).length ?? 0})</h3>
            {!status?.devices.filter(d => d.revokedAt === null).length ? (
              <div style={{ color: 'var(--muted)' }}>暂无已配对手机设备</div>
            ) : (
              status.devices
                .filter(d => d.revokedAt === null)
                .map(d => (
                  <div key={d.id} className="hmr-row">
                    <div className="hmr-row-top">
                      <b>{d.label} ({d.platform})</b>
                      <span className="badge-soft" style={{ color: d.connected ? 'var(--green)' : 'var(--muted)' }}>
                        {d.connected ? '在线' : '离线'}
                      </span>
                    </div>
                    <div style={{ fontSize: 13, color: 'var(--muted)' }}>
                      最近心跳：{fmtTime(d.lastSeenAt)} · 已发布：{fmtTime(d.lastDisplayedAt)} · 已打开：{fmtTime(d.lastOpenedAt)}
                    </div>
                    {d.error && <div style={{ fontSize: 13, color: 'var(--red)' }}>{d.error}</div>}
                    <div style={{ display: 'flex', gap: 6 }}>
                      <button
                        type="button"
                        className="btn-outline"
                        disabled={busy}
                        onClick={() => void hubApi.mobileTestDevice(d.id).then(() => load(false))}
                      >
                        发送测试通知
                      </button>
                      <button
                        type="button"
                        className="btn-danger"
                        disabled={busy}
                        onClick={() => void hubApi.mobileRevokeDevice(d.id).then(() => load(false))}
                      >
                        撤销设备
                      </button>
                    </div>
                  </div>
                ))
            )}
          </div>
        </div>

        <div className="card-panel" style={{ marginTop: 14 }}>
          <h3>最近下发提醒与送达回执 ({status?.notices.length ?? 0})</h3>
          {!status?.notices.length ? (
            <div style={{ color: 'var(--muted)' }}>暂无下发记录</div>
          ) : (
            status.notices.slice(0, 20).map(n => (
              <div key={n.id} className="hmr-row">
                <div className="hmr-row-top">
                  <b>{n.title}</b>
                  <span className="badge-soft">{n.category} · {fmtTime(n.createdAt)}</span>
                </div>
                <div style={{ fontSize: 13, color: 'var(--muted)' }}>
                  {n.targets.map(t => (t.openedAt ? '已打开' : t.displayedAt ? '系统已发布' : t.blockedAt ? '通知被关闭' : t.lastOfferedAt ? '已投递待回执' : '等待拉取')).join(' ｜ ')}
                </div>
              </div>
            ))
          )}
        </div>
      </div>
    </section>
  );
}

export function SettingsView({
  tools,
  theme,
  devMode,
  onToggleTheme,
}: {
  tools: ToolAvailability[];
  theme: 'light' | 'dark';
  devMode: boolean;
  onToggleTheme: () => void;
}) {
  return (
    <section className="page-shell">
      <div className="page-header">
        <div>
          <h1>设置</h1>
          <p>外观、协作工具与运行环境</p>
        </div>
      </div>

      <div className="settings-grid">
        <PluginManagerPanel />
        <DshPluginPanel />
        <div className="card-panel">
          <h3>协作引擎就绪检查</h3>
          {tools.map(t => (
            <div key={t.id} className="hmr-row">
              <div className="hmr-row-top">
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontWeight: 600 }}>
                  <span className={`dot ${t.available ? 'ok' : 'err'}`} />
                  <span>{t.name}</span>
                </span>
                <span style={{ color: t.available ? 'var(--green)' : 'var(--red)', fontSize: 13 }}>
                  {t.available ? '已就绪' : '不可用'}
                </span>
              </div>
              <div className="mono" style={{ fontSize: 13, color: 'var(--muted)', wordBreak: 'break-all' }}>
                {t.path ?? t.reason}
              </div>
            </div>
          ))}
        </div>

        <div className="card-panel">
          <h3>界面与实时热更新</h3>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <span>外观配色方案</span>
            <button type="button" className="btn-outline" onClick={onToggleTheme}>
              {theme === 'light' ? '浅色 · 切换为深色' : '深色 · 切换为浅色'}
            </button>
          </div>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <span>热更新模式 (--dev)</span>
            <span className="badge-soft">{devMode ? '已启用 Vite 实时热更新' : '静态构建产物模式'}</span>
          </div>
        </div>
      </div>
    </section>
  );
}
