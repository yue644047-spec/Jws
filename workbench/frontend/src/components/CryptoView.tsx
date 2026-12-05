import { useEffect, useMemo, useState } from 'react';
import { hubApi } from '../api';
import type {
  BrainEntry,
  BrainGraphSubgraph,
  CryptoEvidence,
  CryptoExternalStatus,
  CryptoNewsRow,
  CryptoOutlook,
  CryptoPrediction,
  CryptoReport,
  CryptoStatusResponse,
  ReferencedHubItem,
} from '../types';

type CryptoTab = 'research' | 'reviews' | 'knowledge' | 'news' | 'alerts';

const BIAS_LABEL: Record<string, string> = {
  bullish: '趋势条件偏强',
  bearish: '趋势条件偏弱',
  mixed: '多空条件分歧',
  insufficient: '资料不足',
};

const DIR_LABEL: Record<string, string> = {
  up: '上涨',
  down: '下跌',
  range: '区间震荡',
  flat: '区间震荡',
  insufficient: '暂不预测',
};

const CONF_LABEL: Record<string, string> = {
  low: '低',
  medium: '中',
  high: '高',
};

const DELIVERY_LABEL: Record<string, string> = {
  pending: '等待提醒条件',
  sending: '正在发送',
  sent: '已提交通道',
  failed: '发送失败',
  uncertain: '结果待核对',
  expired: '已过期',
};

const STAGE_LABEL: Record<string, string> = {
  watch: '观察',
  escalating: '升级报道',
  easing: '缓和报道',
  ongoing: '持续跟踪',
  expired: '已过期',
};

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

function fmtNum(val: number | null | undefined, digits = 2): string {
  if (typeof val !== 'number' || !Number.isFinite(val)) return '—';
  return val.toLocaleString('en-US', { maximumFractionDigits: val < 1 ? 4 : digits });
}

function fmtPct(val: number | null | undefined): string {
  if (typeof val !== 'number' || !Number.isFinite(val)) return '—';
  return `${val >= 0 ? '+' : ''}${val.toFixed(2)}%`;
}

function safeHref(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.href : undefined;
  } catch {
    return undefined;
  }
}

export function CryptoView({
  onCiteToThread,
  onUnreadCountChange,
}: {
  onCiteToThread?: (item: ReferencedHubItem) => void;
  onUnreadCountChange?: (count: number) => void;
}) {
  const [data, setData] = useState<CryptoStatusResponse | null>(null);
  const [external, setExternal] = useState<CryptoExternalStatus | null>(null);
  const [tab, setTab] = useState<CryptoTab>('research');
  const [selectedReportId, setSelectedReportId] = useState<string>('');
  const [loadedReport, setLoadedReport] = useState<CryptoReport | null>(null);
  const [evidenceIds, setEvidenceIds] = useState<string[] | null>(null);
  const [coinFilter, setCoinFilter] = useState<string>('');
  const [newsQuery, setNewsQuery] = useState<string>('');
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [cryptoEntries, setCryptoEntries] = useState<BrainEntry[]>([]);
  const [cryptoGraph, setCryptoGraph] = useState<BrainGraphSubgraph>({ entities: [], relations: [] });
  const [kbTitle, setKbTitle] = useState('');
  const [kbContent, setKbContent] = useState('');
  const [kbQuery, setKbQuery] = useState('');
  const [kbRecallText, setKbRecallText] = useState<string | null>(null);
  const [kbNotice, setKbNotice] = useState<string | null>(null);

  const loadAll = async () => {
    try {
      const [cryptoRes, extRes, entriesRes, graphRes, allGraphRes, allEntriesRes] = await Promise.all([
        hubApi.cryptoStatus(),
        hubApi.externalStatus().catch(() => null),
        hubApi.brainEntries({ scopeType: 'domain', scopeId: 'research.crypto' }).catch(() => ({ entries: [] })),
        hubApi.brainGraph({ scopeType: 'domain', scopeId: 'research.crypto' }).catch(() => ({ entities: [], relations: [] })),
        hubApi.brainGraph({}).catch(() => ({ entities: [], relations: [] })),
        hubApi.brainEntries({}).catch(() => ({ entries: [] })),
      ]);
      setData(cryptoRes);
      if (extRes) setExternal(extRes);

      const isCryptoRelated = (name: string, scopeId?: string, entityType?: string) =>
        scopeId === 'research.crypto' ||
        entityType === 'coin' ||
        entityType === 'asset' ||
        /^(BTC|ETH|ZEC|USDT|OKX|BLS|CPI|FOMC)$/iu.test(name.trim()) ||
        /币圈|正式日预测与到期复盘/u.test(name);

      const mergedEntryMap = new Map<string, BrainEntry>();
      for (const e of entriesRes.entries) mergedEntryMap.set(e.id, e);
      for (const e of allEntriesRes.entries) {
        if (isCryptoRelated(`${e.title} ${e.tags.join(' ')}`, e.scopeId)) {
          mergedEntryMap.set(e.id, e);
        }
      }
      setCryptoEntries([...mergedEntryMap.values()]);

      const mergedEntityMap = new Map<string, BrainGraphSubgraph['entities'][number]>();
      for (const ent of graphRes.entities) {
        if (ent.name.trim() !== '---') mergedEntityMap.set(ent.id, ent);
      }
      for (const ent of allGraphRes.entities) {
        if (ent.name.trim() !== '---' && isCryptoRelated(ent.name, ent.scopeId, ent.entityType)) {
          mergedEntityMap.set(ent.id, ent);
        }
      }
      const relMap = new Map<string, BrainGraphSubgraph['relations'][number]>();
      for (const rel of [...graphRes.relations, ...allGraphRes.relations]) {
        if (mergedEntityMap.has(rel.fromEntityId) && mergedEntityMap.has(rel.toEntityId)) {
          relMap.set(rel.id, rel);
        }
      }
      setCryptoGraph({
        entities: [...mergedEntityMap.values()],
        relations: [...relMap.values()],
      });
      onUnreadCountChange?.(cryptoRes.alerts.filter(a => a.readAt === null).length);
      setErrorMsg(null);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '读取币圈数据失败');
    }
  };

  useEffect(() => {
    void loadAll();
    const timer = window.setInterval(() => {
      void loadAll();
    }, 15_000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    if (!selectedReportId) {
      setLoadedReport(null);
      return;
    }
    let alive = true;
    void hubApi
      .cryptoReport(selectedReportId)
      .then(rep => {
        if (alive) setLoadedReport(rep);
      })
      .catch(err => {
        if (alive) setErrorMsg(err instanceof Error ? err.message : '读取历史报告失败');
      });
    return () => {
      alive = false;
    };
  }, [selectedReportId]);

  const activeReport = selectedReportId ? loadedReport : (data?.report ?? null);

  const unreadAlerts = useMemo(
    () => (data?.alerts ?? []).filter(a => a.readAt === null).length,
    [data?.alerts],
  );

  const filteredNews = useMemo(() => {
    const q = newsQuery.trim().toLowerCase();
    return (data?.news ?? [])
      .filter((row: CryptoNewsRow) => {
        if (coinFilter && !row.coins.includes(coinFilter)) return false;
        if (!q) return true;
        return [row.title, row.excerpt, row.chinese?.title, row.chinese?.excerpt, ...(row.topics ?? [])]
          .filter(Boolean)
          .join('\n')
          .toLowerCase()
          .includes(q);
      })
      .slice(0, 60);
  }, [data?.news, coinFilter, newsQuery]);

  const evidenceRows = useMemo(() => {
    if (!evidenceIds || !activeReport) return [];
    const byId = new Map<string, CryptoEvidence>(activeReport.evidence.map(e => [e.id, e]));
    return evidenceIds.map(id => byId.get(id)).filter((x): x is CryptoEvidence => Boolean(x));
  }, [evidenceIds, activeReport]);

  const runAction = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setErrorMsg(null);
    try {
      await fn();
      await loadAll();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '操作失败');
    } finally {
      setBusy(false);
    }
  };

  const saveCryptoKnowledge = async (
    title: string,
    content: string,
    kind: 'lesson' | 'knowledge' | 'fact' = 'knowledge',
    tags: string[] = ['crypto'],
  ) => {
    setBusy(true);
    setKbNotice(null);
    try {
      await hubApi.brainRemember({
        scopeType: 'domain',
        scopeId: 'research.crypto',
        kind,
        title: title.trim(),
        content: content.trim(),
        tags,
      });
      setKbNotice(`已沉淀至币圈知识模块：「${title.trim()}」`);
      await loadAll();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '写入币圈知识失败');
    } finally {
      setBusy(false);
    }
  };

  const handleKbRecall = async () => {
    const q = kbQuery.trim();
    if (!q) return;
    setBusy(true);
    try {
      const res = await hubApi.brainRecall({ query: q, domainId: 'research.crypto', graphHops: 2 });
      setKbRecallText(res.contextText || '未命中相关币圈知识。');
    } catch (err) {
      setKbRecallText(err instanceof Error ? err.message : '检索失败');
    } finally {
      setBusy(false);
    }
  };

  const handleAddCryptoKb = async () => {
    if (!kbTitle.trim() || !kbContent.trim()) return;
    await saveCryptoKnowledge(kbTitle, kbContent, 'knowledge', ['crypto', 'manual']);
    setKbTitle('');
    setKbContent('');
  };

  const latestModelReport = useMemo(
    () => (data?.reports ?? []).find(r => r.mode === 'model-api') ?? null,
    [data?.reports],
  );

  const citeReportToThread = (rep: CryptoReport) => {
    if (!onCiteToThread) return;
    const summary = rep.outlooks
      .map(o => {
        const pred = o.predictions?.find(p => p.days === 1);
        const dir = pred ? (DIR_LABEL[pred.direction] ?? pred.direction) : BIAS_LABEL[o.bias];
        return `${o.coin}: 现价 ${fmtNum(o.spot)} USDT | 24h=${dir} | 7d=${fmtPct(o.return7d)} | ${pred?.thesis ?? o.modelSummary ?? ''}`;
      })
      .join('\n');
    onCiteToThread({
      id: `crypto-${rep.id}`,
      title: `币圈研判 (${fmtTime(rep.forecastAt ?? rep.at)})`,
      summary,
      app: '币圈 Agent',
      source: 'crypto-agent',
    });
  };

  return (
    <section className="page-shell">
      <div className="page-header">
        <div>
          <h1>币圈研究</h1>
          <p>
            BTC / ETH / ZEC · 行情、研判与风险预警
          </p>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <button
            type="button"
            className="btn-outline"
            disabled={busy}
            onClick={() => void loadAll()}
          >
            刷新
          </button>
          {data && (
            <button
              type="button"
              className="btn-outline"
              disabled={busy || data.busy}
              onClick={() => void runAction(() => hubApi.cryptoSettings({ enabled: !data.settings.enabled }))}
            >
              {data.settings.enabled ? '暂停自动检查' : '开启自动检查'}
            </button>
          )}
          <button
            type="button"
            className="btn-primary"
            disabled={busy || Boolean(data?.busy)}
            onClick={() => void runAction(() => hubApi.cryptoCheck())}
          >
            {data?.busy ? '正在研判…' : '开始研判'}
          </button>
        </div>
      </div>

      <div className="crypto-scroll">
        {errorMsg && <div className="crypto-banner error">{errorMsg}</div>}
        {data?.run?.error && (
          <div className="crypto-banner warn">
            最近检查提示：{data.run.error}
          </div>
        )}
        {data?.modelApiError && (
          <div className="crypto-banner warn">
            模型接口提示：{data.modelApiError}
          </div>
        )}

        {/* Top status + OKX live tickers */}
        <div className="crypto-top-bar">
          {external && (
            <div className="okx-ticker-strip">
              {external.symbols.map(({ symbol, quote }) => {
                const up = (quote?.change24h ?? 0) >= 0;
                return (
                  <div key={symbol} className="okx-ticker-card">
                    <div className="okx-ticker-head">
                      <b>{symbol}</b>
                      <span className={`okx-chg ${up ? 'up' : 'down'}`}>
                        {quote ? fmtPct(quote.change24h) : '—'}
                      </span>
                    </div>
                    <div className="okx-ticker-price mono">
                      {quote ? `${fmtNum(quote.last)} USDT` : '—'}
                    </div>
                    {quote && (
                      <div className="okx-ticker-meta">
                        24h 高 {fmtNum(quote.high24h)} / 低 {fmtNum(quote.low24h)} · 更新 {fmtTime(quote.at)}
                      </div>
                    )}
                  </div>
                );
              })}
              <div className="okx-ticker-card">
                <div className="okx-ticker-head">
                  <b>OKX 实时监控</b>
                  <span className="badge-soft">{external.ticks} 次采样</span>
                </div>
                <div className="okx-ticker-meta" style={{ marginTop: 4 }}>
                  {external.rules.map(r => `${r.symbol.split('-')[0]} ${r.type === 'change24h' ? `24h≥${r.value}%` : `${r.type} ${r.value}`}`).join(' · ')}
                </div>
                {external.recent[0] && (
                  <div className="okx-ticker-meta">
                    最近触发：{external.recent[0].title} ({fmtTime(external.recent[0].at)})
                  </div>
                )}
              </div>
            </div>
          )}
          <details className="crypto-runtime">
            <summary><span className={data?.busy ? 'dot busy' : data?.run?.error ? 'dot warn' : 'dot'} /><span>运行详情与设置</span><span>{data?.busy ? '检查中' : data?.settings.enabled ? '自动检查已开启' : '自动检查已暂停'}</span></summary>
            <div className="crypto-runtime-body">
          <div className="crypto-status-pills">
            <span className="badge-soft">
              <span className={`dot ${data?.busy ? 'busy' : data?.settings.enabled ? 'ok' : 'warn'}`} style={{ marginRight: 6, display: 'inline-block' }} />
              {data?.busy ? '正在巡检' : data?.settings.enabled ? `每 ${Math.round((data.settings.intervalMs ?? 1_800_000) / 60_000)} 分钟自动巡检` : '自动巡检已暂停'}
            </span>
            {data?.model && <span className="badge-soft mono">{data.model.provider} / {data.model.model}</span>}
            {data?.localization && (
              <span className="badge-soft">
                中文资讯 {data.localization.ready}/{data.localization.total}
              </span>
            )}
            <span className="badge-soft">历史报告 {data?.reports.length ?? 0} 份</span>
            <span className="badge-soft">
              正式复盘命中 {data?.reviewStats.dailyMatched ?? 0}/{data?.reviewStats.dailyEvaluated ?? 0}（待到期 {data?.reviewStats.dailyPending ?? 0}）
            </span>
            {data && (
              <>
                <label className="crypto-toggle">
                  <input
                    type="checkbox"
                    checked={data.settings.useModel}
                    disabled={busy || data.busy}
                    onChange={e => void runAction(() => hubApi.cryptoSettings({ useModel: e.target.checked }))}
                  />
                  DeepSeek 走向预测
                </label>
                <label className="crypto-toggle">
                  <input
                    type="checkbox"
                    checked={data.settings.notify}
                    disabled={busy || data.busy}
                    onChange={e => void runAction(() => hubApi.cryptoSettings({ notify: e.target.checked }))}
                  />
                  主动预警
                </label>
              </>
            )}
          </div>
          {data?.run?.stages && data.run.stages.length > 0 && (
            <div className="crypto-stage-strip">
              {data.run.stages.map((st, idx) => (
                <div
                  key={`${st.role}-${idx}`}
                  className={`stage-pill ${st.status === 'done' ? 'completed' : st.status === 'failed' ? 'failed' : st.status === 'running' ? 'running' : ''}`}
                  title={st.summary}
                >
                  <span className={`dot ${st.status === 'done' ? 'ok' : st.status === 'failed' ? 'err' : st.status === 'degraded' ? 'warn' : st.status === 'running' ? 'busy' : ''}`} />
                  <span>{st.role}</span>
                  <span style={{ fontSize: 13 }}>{st.status === 'done' ? '完成' : st.status === 'degraded' ? '降级' : st.status === 'failed' ? '失败' : st.status === 'running' ? '运行中' : '待执行'}</span>
                </div>
              ))}
            </div>
          )}
            </div>
          </details>
        </div>

        {/* Sub-navigation tabs */}
        <div className="crypto-subtabs">
          <button type="button" className={`file-pill${tab === 'research' ? ' active' : ''}`} onClick={() => setTab('research')}>
            分析与预测
          </button>
          <button type="button" className={`file-pill${tab === 'reviews' ? ' active' : ''}`} onClick={() => setTab('reviews')}>
            复盘 ({data?.reviews.length ?? 0})
          </button>
          <button type="button" className={`file-pill${tab === 'knowledge' ? ' active' : ''}`} onClick={() => setTab('knowledge')}>
            知识 ({cryptoEntries.length})
          </button>
          <button type="button" className={`file-pill${tab === 'news' ? ' active' : ''}`} onClick={() => setTab('news')}>
            情报 ({data?.news.length ?? 0})
          </button>
          <button type="button" className={`file-pill${tab === 'alerts' ? ' active' : ''}`} onClick={() => setTab('alerts')}>
            预警 {unreadAlerts > 0 ? `(${unreadAlerts} 未读)` : `(${data?.alerts.length ?? 0})`}
          </button>
        </div>

        {tab === 'research' && (
          <div className="crypto-section">
            <div className="crypto-toolbar">
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <span style={{ fontSize: 13, color: 'var(--muted)' }}>切换研判报告：</span>
                <select
                  className="select-mini"
                  value={selectedReportId}
                  onChange={e => setSelectedReportId(e.target.value)}
                >
                  <option value="">
                    最新报告 ({data?.report ? `${fmtTime(data.report.forecastAt ?? data.report.at)} · ${data.report.mode === 'model-api' ? '模型 API' : '规则研判'}` : '暂无'})
                  </option>
                  {(data?.reports ?? []).map(r => (
                    <option key={r.id} value={r.id}>
                      {fmtTime(r.at)} · {r.mode === 'model-api' ? 'DeepSeek 模型' : '规则分析'} · {r.id.slice(0, 8)}
                    </option>
                  ))}
                </select>
                {!selectedReportId && data?.report?.mode !== 'model-api' && latestModelReport && (
                  <button
                    type="button"
                    className="btn-outline"
                    onClick={() => setSelectedReportId(latestModelReport.id)}
                  >
                    查看最近一份 DeepSeek 模型报告 ({fmtTime(latestModelReport.at)})
                  </button>
                )}
              </div>
              {activeReport && onCiteToThread && (
                <button type="button" className="btn-outline" onClick={() => citeReportToThread(activeReport)}>
                  引用本份研判到工作台对话
                </button>
              )}
            </div>

            {!activeReport ? (
              <div className="card-panel">暂无研判报告，点击右上角「开始研判」生成报告。</div>
            ) : (
              <>
                {activeReport.modelError && (
                  <div className="crypto-banner warn">本份报告模型部分降级：{activeReport.modelError}（已保留规则趋势与原始技术/资讯证据）</div>
                )}

                <div className="crypto-outlook-grid">
                  {activeReport.outlooks.map((out: CryptoOutlook) => {
                    const pred: CryptoPrediction | undefined = out.predictions?.find(p => p.days === 1);
                    const hasModelPred = pred?.basis === 'model' && pred.direction !== 'insufficient';
                    const unavailable = out.bias === 'insufficient' && !hasModelPred && out.spot == null &&
                      !out.technical && !out.positioning && !out.hourly && !pred?.factors && !pred?.evidenceIds?.length &&
                      !out.bullish.length && !out.bearish.length && !out.reasons.length && !out.scenarios.length &&
                      out.return7d == null && out.return30d == null;
                    if (unavailable) return (
                      <article key={out.coin} className="card-panel crypto-coin-card crypto-unavailable">
                        <h2>{out.coin}</h2>
                        <p>{pred?.thesis || out.modelSummary || '资料不足，暂不形成方向判断。'}</p>
                      </article>
                    );
                    return (
                      <article key={out.coin} className="card-panel crypto-coin-card">
                        <div className="crypto-coin-head">
                          <div>
                            <h2>{out.coin}</h2>
                            <span style={{ fontSize: 13, color: 'var(--muted)' }}>
                              起点现价 {fmtTime(out.spotAt ?? out.asOf)}
                            </span>
                          </div>
                          <div style={{ textAlign: 'right' }}>
                            <div className="crypto-spot-price mono">
                              {out.spot !== null ? `${fmtNum(out.spot)} USDT` : '现价缺失'}
                            </div>
                            <span className={`crypto-dir-badge ${hasModelPred ? pred.direction : out.bias}`}>
                              24h：{hasModelPred ? DIR_LABEL[pred.direction] : (BIAS_LABEL[out.bias] ?? '规则分析')}
                            </span>
                          </div>
                        </div>

                        {pred ? (
                          <div className="crypto-pred-box">
                            <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 13, color: 'var(--muted)' }}>
                              <span>未来 24 小时预测（{hasModelPred ? `主观把握：${CONF_LABEL[pred.confidence] ?? pred.confidence}` : '模型未给出方向'}）</span>
                              {pred.factors?.weights && (
                                <span>消息 {pred.factors.weights.news}% / 技术 {pred.factors.weights.technical}%</span>
                              )}
                            </div>
                            <p style={{ fontSize: 13, fontWeight: 500 }}>{pred.thesis}</p>
                            <div className="crypto-pred-conds">
                              {pred.trigger && <div><b>触发：</b>{pred.trigger}</div>}
                              {pred.invalidation && <div><b>失效：</b>{pred.invalidation}</div>}
                              {pred.risks?.length > 0 && <div><b>风险：</b>{pred.risks.join('；')}</div>}
                            </div>
                            {pred.factors && (
                              <div className="crypto-factors-mini">
                                {pred.factors.news && (
                                  <div><b>消息面 ({DIR_LABEL[pred.factors.news.direction] ?? pred.factors.news.direction})：</b>{pred.factors.news.reason}</div>
                                )}
                                {pred.factors.technical && (
                                  <div><b>技术面 ({DIR_LABEL[pred.factors.technical.direction] ?? pred.factors.technical.direction})：</b>{pred.factors.technical.reason}</div>
                                )}
                                {pred.factors.fusionReason && (
                                  <div style={{ color: 'var(--muted)' }}>综合：{pred.factors.fusionReason}</div>
                                )}
                              </div>
                            )}
                            {pred.evidenceIds?.length > 0 && (
                              <button type="button" className="link-btn" onClick={() => setEvidenceIds(pred.evidenceIds)}>
                                查看预测引用证据 ({pred.evidenceIds.length})
                              </button>
                            )}
                          </div>
                        ) : (
                          <div className="crypto-pred-box">
                            <span style={{ color: 'var(--muted)', fontSize: 13 }}>当前报告未包含模型 24h 预测（规则趋势：{BIAS_LABEL[out.bias] ?? out.bias}）</span>
                          </div>
                        )}

                        <div className="crypto-metrics-row">
                          {out.return7d != null && <span>7日：{fmtPct(out.return7d)}</span>}
                          {out.return30d != null && <span>30日：{fmtPct(out.return30d)}</span>}
                          {out.hourly && (
                            <>
                              <span>24h动量：{fmtPct(out.hourly.return24h)}</span>
                              <span>RSI14：{fmtNum(out.hourly.rsi14, 1)}</span>
                            </>
                          )}
                        </div>

                        {out.positioning && (
                          <div className="crypto-metrics-row">
                            <span>
                              资金费率：{out.positioning.fundingRate !== undefined ? `${(out.positioning.fundingRate * 100).toFixed(5)}%` : '—'}
                            </span>
                            <span>
                              持仓名义：{out.positioning.openInterestUsd !== undefined ? `${fmtNum(out.positioning.openInterestUsd, 0)} USD` : '—'}
                              {out.positioning.openInterestChangePct !== undefined ? ` (${fmtPct(out.positioning.openInterestChangePct)})` : ''}
                            </span>
                          </div>
                        )}

                        {out.modelSummary && (
                          <div className="crypto-summary-note">{out.modelSummary}</div>
                        )}

                        <details className="crypto-details">
                          <summary>多周期技术结构、顺逆风证据与情景推演</summary>
                          <div className="crypto-details-body">
                            {out.technical && (
                              <>
                                <p style={{ fontSize: 13, color: 'var(--muted)' }}>{out.technical.reason}</p>
                                <table className="crypto-table">
                                  <thead>
                                    <tr>
                                      <th>周期</th>
                                      <th>方向</th>
                                      <th>EMA12/26</th>
                                      <th>RSI14</th>
                                      <th>支撑/压力</th>
                                    </tr>
                                  </thead>
                                  <tbody>
                                    {out.technical.frames.map(f => (
                                      <tr key={f.period}>
                                        <td>{f.period}</td>
                                        <td>{f.fresh ? (DIR_LABEL[f.direction ?? ''] ?? f.direction ?? '—') : '不足'}</td>
                                        <td className="mono">{fmtNum(f.ema12)} / {fmtNum(f.ema26)}</td>
                                        <td className="mono">{fmtNum(f.rsi14, 1)}</td>
                                        <td className="mono">{fmtNum(f.support)} / {fmtNum(f.resistance)}</td>
                                      </tr>
                                    ))}
                                  </tbody>
                                </table>
                              </>
                            )}

                            {out.bullish.length > 0 && (
                              <div>
                                <h4>顺风证据</h4>
                                {out.bullish.map((b, i) => (
                                  <p key={i} className="crypto-evidence-line">
                                    {b.text}{' '}
                                    {b.evidenceIds.length > 0 && (
                                      <button type="button" className="link-btn" onClick={() => setEvidenceIds(b.evidenceIds)}>
                                        来源
                                      </button>
                                    )}
                                  </p>
                                ))}
                              </div>
                            )}

                            {out.bearish.length > 0 && (
                              <div>
                                <h4>逆风与相反证据</h4>
                                {out.bearish.map((b, i) => (
                                  <p key={i} className="crypto-evidence-line">
                                    {b.text}{' '}
                                    {b.evidenceIds.length > 0 && (
                                      <button type="button" className="link-btn" onClick={() => setEvidenceIds(b.evidenceIds)}>
                                        来源
                                      </button>
                                    )}
                                  </p>
                                ))}
                              </div>
                            )}

                            {out.reasons.length > 0 && (
                              <div>
                                <h4>规则依据</h4>
                                {out.reasons.map((r, i) => (
                                  <p key={i} className="crypto-evidence-line">
                                    {r.text}{' '}
                                    {r.evidenceIds.length > 0 && (
                                      <button type="button" className="link-btn" onClick={() => setEvidenceIds(r.evidenceIds)}>
                                        来源
                                      </button>
                                    )}
                                  </p>
                                ))}
                              </div>
                            )}

                            {out.scenarios.length > 0 && (
                              <div>
                                <h4>情景推演</h4>
                                {out.scenarios.map((sc, i) => (
                                  <div key={i} style={{ fontSize: 13, marginTop: 4 }}>
                                    <b>{sc.name}：</b>{sc.trigger}（失效：{sc.invalidation}）
                                  </div>
                                ))}
                              </div>
                            )}
                          </div>
                        </details>
                      </article>
                    );
                  })}
                </div>

                {/* Macro indicators */}
                <div className="card-panel">
                  <h3>宏观与流动性观测</h3>
                  <div className="crypto-macro-grid">
                    {activeReport.macro.map(m => {
                      const href = safeHref(m.url);
                      return (
                        <div key={m.id} className="hmr-row">
                          <div className="hmr-row-top">
                            {href ? (
                              <a href={href} target="_blank" rel="noreferrer" className="link-btn">{m.name}</a>
                            ) : (
                              <b>{m.name}</b>
                            )}
                            <span className="mono" style={{ fontWeight: 600 }}>
                              {m.value === null ? '—' : `${fmtNum(m.value)}${m.id === 'DGS10' ? '%' : ''}`}
                            </span>
                          </div>
                          <div style={{ fontSize: 13, color: 'var(--muted)' }}>
                            {m.date ?? '无观测'}{m.stale ? ' · 过期/缺失' : ''} · 5日变化 {m.change5 === null ? '—' : `${m.change5 >= 0 ? '+' : ''}${m.change5.toFixed(2)}${m.id === 'DGS10' ? ' pct' : '%'}`}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              </>
            )}
          </div>
        )}

        {tab === 'news' && (
          <div className="crypto-section">
            <div className="settings-grid" style={{ padding: 0 }}>
              <div className="card-panel">
                <h3>国际事件持续跟踪 ({data?.intelligence.events.length ?? 0})</h3>
                {!data?.intelligence.events.length ? (
                  <div style={{ color: 'var(--muted)' }}>暂无活跃国际事件</div>
                ) : (
                  data.intelligence.events.slice(0, 12).map(ev => {
                    const href = safeHref(ev.url);
                    return (
                      <div key={ev.id} className="hmr-row">
                        <div className="hmr-row-top">
                          {href ? <a href={href} target="_blank" rel="noreferrer" className="link-btn">{ev.title}</a> : <b>{ev.title}</b>}
                          <span className="badge-soft">{STAGE_LABEL[ev.stage] ?? ev.stage}</span>
                        </div>
                        <div style={{ fontSize: 13, color: 'var(--ink-2)' }}>{ev.description}</div>
                        <div style={{ fontSize: 13, color: 'var(--muted)' }}>
                          {ev.publishers.join('、')} · 发布 {fmtTime(ev.publishedAt)} · 首次发现 {fmtTime(ev.firstSeenAt)}
                        </div>
                      </div>
                    );
                  })
                )}
              </div>

              <div className="card-panel">
                <h3>官方日程与事前提醒 ({data?.intelligence.calendar.length ?? 0})</h3>
                {!data?.intelligence.calendar.length ? (
                  <div style={{ color: 'var(--muted)' }}>暂无未来官方日程</div>
                ) : (
                  data.intelligence.calendar
                    .filter(c => c.at >= Date.now() - 86_400_000)
                    .slice(0, 12)
                    .map(c => {
                      const href = safeHref(c.url);
                      return (
                        <div key={c.id} className="hmr-row">
                          <div className="hmr-row-top">
                            {href ? <a href={href} target="_blank" rel="noreferrer" className="link-btn">{c.title}</a> : <b>{c.title}</b>}
                            <span className="badge-soft">{fmtTime(c.at)}</span>
                          </div>
                          <div style={{ fontSize: 13, color: 'var(--ink-2)' }}>{c.note}</div>
                          <div style={{ fontSize: 13, color: 'var(--muted)' }}>{c.source} · 观测 {fmtTime(c.observedAt)}</div>
                        </div>
                      );
                    })
                )}
              </div>
            </div>

            <div className="card-panel">
              <div className="crypto-toolbar" style={{ marginBottom: 4 }}>
                <h3>事件与中文资讯 ({filteredNews.length} / {data?.news.length ?? 0})</h3>
                <div style={{ display: 'flex', gap: 8 }}>
                  <select className="select-mini" value={coinFilter} onChange={e => setCoinFilter(e.target.value)}>
                    <option value="">全部币种</option>
                    <option value="BTC">BTC</option>
                    <option value="ZEC">ZEC</option>
                    <option value="ETH">ETH</option>
                  </select>
                  <input
                    className="input-box"
                    style={{ width: 240 }}
                    placeholder="搜索标题、主题或摘要…"
                    value={newsQuery}
                    onChange={e => setNewsQuery(e.target.value)}
                  />
                </div>
              </div>

              {filteredNews.length === 0 ? (
                <div style={{ color: 'var(--muted)' }}>没有匹配的资讯</div>
              ) : (
                filteredNews.map(row => {
                  const zhReady = row.chinese && ['translated', 'original-zh'].includes(row.chinese.status) && row.chinese.title.trim();
                  const href = safeHref(row.url);
                  return (
                    <div key={row.id} className="hmr-row">
                      <div className="hmr-row-top">
                        {href ? (
                          <a href={href} target="_blank" rel="noreferrer" className="link-btn" style={{ fontWeight: 600 }}>
                            {zhReady ? row.chinese!.title : row.title}
                          </a>
                        ) : (
                          <b>{zhReady ? row.chinese!.title : row.title}</b>
                        )}
                        <span className="badge-soft">{row.coins.join(' / ')}</span>
                      </div>
                      <div style={{ fontSize: 13, color: 'var(--ink-2)' }}>
                        {(zhReady ? row.chinese!.excerpt : row.excerpt).slice(0, 320)}
                      </div>
                      <div style={{ fontSize: 13, color: 'var(--muted)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
                        <span>{row.publishers.join('、')} · {row.topics.join(' / ')} · {fmtTime(row.publishedAt ?? row.updatedAt)}</span>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                          <button
                            type="button"
                            className="btn-outline"
                            style={{ height: 22, padding: '0 8px', fontSize: 13 }}
                            disabled={busy}
                            onClick={() => {
                              const title = zhReady ? row.chinese!.title : row.title;
                              const body = zhReady ? row.chinese!.excerpt : row.excerpt;
                              void saveCryptoKnowledge(
                                `[${row.coins.join('/')}] ${title}`,
                                `来源：${row.publishers.join('、')} | 主题：${row.topics.join('/')}\n分析摘要：${body}`,
                                'fact',
                                ['crypto', 'news', ...row.coins],
                              );
                            }}
                          >
                            沉淀到币圈知识
                          </button>
                          {zhReady && (
                            <details>
                              <summary style={{ cursor: 'pointer' }}>查看英文原文</summary>
                              <div style={{ marginTop: 4 }}>{row.title} — {row.excerpt}</div>
                            </details>
                          )}
                        </div>
                      </div>
                    </div>
                  );
                })
              )}
            </div>

            <details className="card-panel">
              <summary style={{ cursor: 'pointer', fontWeight: 600, fontSize: 13 }}>
                数据采集来源健康状态 ({(activeReport?.sources.length ?? 0) + (data?.intelligence.sources.length ?? 0)})
              </summary>
              <div className="crypto-macro-grid" style={{ marginTop: 10 }}>
                {[...(activeReport?.sources ?? []), ...(data?.intelligence.sources ?? [])].map((src, i) => {
                  const href = safeHref(src.url);
                  return (
                    <div key={`${src.id}-${i}`} className="hmr-row">
                      <div className="hmr-row-top">
                        {href ? <a href={href} target="_blank" rel="noreferrer" className="link-btn">{src.name}</a> : <b>{src.name}</b>}
                        <span style={{ color: src.ok ? 'var(--green)' : 'var(--red)', fontSize: 13 }}>
                          {src.ok ? `正常 · ${src.count} 条` : '异常'}
                        </span>
                      </div>
                      <div style={{ fontSize: 13, color: 'var(--muted)' }}>
                        {fmtTime(src.at)}{src.error ? ` · ${src.error}` : ''}
                      </div>
                    </div>
                  );
                })}
              </div>
            </details>
          </div>
        )}

        {tab === 'alerts' && (
          <div className="crypto-section">
            <div className="card-panel">
              <h3>风险与价格预警 ({data?.alerts.length ?? 0})</h3>
              {!data?.alerts.length ? (
                <div style={{ color: 'var(--muted)' }}>暂无预警记录</div>
              ) : (
                data.alerts.slice(0, 60).map(a => (
                  <div key={a.id} className="hmr-row">
                    <div className="hmr-row-top">
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        {!a.readAt && <span className="dot busy" />}
                        <b>{a.title}</b>
                      </div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                        <span className="badge-soft">{DELIVERY_LABEL[a.delivery] ?? a.delivery}</span>
                        {a.reportId && (
                          <button
                            type="button"
                            className="btn-outline"
                            onClick={() => {
                              setSelectedReportId(a.reportId!);
                              setTab('research');
                            }}
                          >
                            查看对应报告
                          </button>
                        )}
                        {a.readAt === null ? (
                          <button
                            type="button"
                            className="btn-outline"
                            disabled={busy}
                            onClick={() => void runAction(() => hubApi.cryptoReadAlert(a.id))}
                          >
                            标记已读
                          </button>
                        ) : (
                          <span style={{ fontSize: 13, color: 'var(--muted)' }}>已读 {fmtTime(a.readAt)}</span>
                        )}
                      </div>
                    </div>
                    <div style={{ fontSize: 13, color: 'var(--ink-2)', whiteSpace: 'pre-wrap' }}>{a.reason}</div>
                    <div style={{ fontSize: 13, color: 'var(--muted)' }}>
                      触发时间：{fmtTime(a.at)}{a.error ? ` · 通道说明：${a.error}` : ''}
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>
        )}

        {tab === 'reviews' && (
          <div className="crypto-section">
            <div className="settings-grid" style={{ padding: 0 }}>
              <div className="card-panel">
                <h3>每日复盘与权重反馈</h3>
                <p style={{ fontSize: 13, color: 'var(--ink-2)' }}>
                  {data?.learning?.note || `正式 1 天样本已核对 ${data?.reviewStats.dailyEvaluated ?? 0} 条，命中 ${data?.reviewStats.dailyMatched ?? 0} 条，待到期 ${data?.reviewStats.dailyPending ?? 0} 条。`}
                </p>
                {(data?.learning?.byCoin ?? []).map(item => (
                  <div key={item.coin} className="hmr-row">
                    <div className="hmr-row-top">
                      <b>{item.coin}</b>
                      <span className="badge-soft">命中 {item.matched}/{item.sampleCount}</span>
                    </div>
                    {item.recommendedWeights && (
                      <div style={{ fontSize: 13, color: 'var(--muted)' }}>
                        先验参考权重：消息 {item.recommendedWeights.news}% / 技术 {item.recommendedWeights.technical}%
                      </div>
                    )}
                    {item.lessons?.map((lesson, idx) => (
                      <div key={idx} style={{ fontSize: 13, color: 'var(--ink-2)' }}>• {lesson}</div>
                    ))}
                  </div>
                ))}
              </div>

              <div className="card-panel">
                <h3>每日正式预测样本 ({data?.dailySamples.length ?? 0})</h3>
                {!data?.dailySamples.length ? (
                  <div style={{ color: 'var(--muted)' }}>暂无每日正式样本</div>
                ) : (
                  data.dailySamples.map(s => (
                    <div key={s.id} className="hmr-row">
                      <div className="hmr-row-top">
                        <b>{s.dailyKey ?? '正式日样本'} · {fmtTime(s.at)}</b>
                        <button
                          type="button"
                          className="btn-outline"
                          onClick={() => {
                            setSelectedReportId(s.id);
                            setTab('research');
                          }}
                        >
                          查看冻结报告
                        </button>
                      </div>
                      <div style={{ fontSize: 13, color: 'var(--ink-2)' }}>
                        {s.outlooks.map(o => {
                          const p = o.predictions?.find(x => x.days === 1);
                          return `${o.coin}: ${p ? DIR_LABEL[p.direction] : '—'} (现价 ${fmtNum(o.close)})`;
                        }).join(' ｜ ')}
                      </div>
                    </div>
                  ))
                )}
              </div>
            </div>

            <div className="card-panel">
              <h3>预测 vs 实际走向对比记录 ({data?.reviews.length ?? 0})</h3>
              {kbNotice && <div className="crypto-banner warn" style={{ marginBottom: 8 }}>{kbNotice}</div>}
              {!data?.reviews.length ? (
                <div style={{ color: 'var(--muted)' }}>暂无到期复盘对比记录</div>
              ) : (
                <table className="crypto-table">
                  <thead>
                    <tr>
                      <th>币种</th>
                      <th>周期</th>
                      <th>基准价 → 实际价</th>
                      <th>预测方向</th>
                      <th>实际涨跌</th>
                      <th>对比判定</th>
                      <th>核对时间</th>
                      <th>操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.reviews.slice(0, 40).map((r, i) => {
                      const actualDir = r.outcome === 'up' ? '实际走高' : r.outcome === 'down' ? '实际走低' : '区间震荡';
                      const predText = DIR_LABEL[r.predictionDirection ?? ''] ?? '规则趋势';
                      return (
                        <tr key={`${r.reportId}-${r.coin}-${i}`}>
                          <td><b>{r.coin}</b></td>
                          <td>{r.days} 天</td>
                          <td className="mono">{fmtNum(r.start)} → {fmtNum(r.end)}</td>
                          <td>{predText}</td>
                          <td className="mono" style={{ color: r.change >= 0 ? 'var(--green)' : 'var(--red)' }}>
                            {fmtPct(r.change)} ({actualDir})
                          </td>
                          <td>{r.matched === null ? '不计命中' : r.matched ? '✅ 命中' : '❌ 偏差'}</td>
                          <td>{fmtTime(r.priceAt)}</td>
                          <td style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                            <button
                              type="button"
                              className="link-btn"
                              onClick={() => {
                                setSelectedReportId(r.reportId);
                                setTab('research');
                              }}
                            >
                              原报告
                            </button>
                            <button
                              type="button"
                              className="btn-outline"
                              style={{ height: 22, padding: '0 6px', fontSize: 13 }}
                              disabled={busy}
                              onClick={() =>
                                void saveCryptoKnowledge(
                                  `${r.coin} ${r.days}天预测对比 (${r.matched ? '命中' : '偏差'})`,
                                  `基准价 ${fmtNum(r.start)} → 实际价 ${fmtNum(r.end)} (${fmtPct(r.change)})\n预测：${predText} ｜ 实际：${actualDir} ｜ 结论：${r.matched === null ? '观望' : r.matched ? '命中' : '出现偏差，需结合当时消息面/技术面权重复盘'}`,
                                  'lesson',
                                  ['crypto', 'review', r.coin],
                                )
                              }
                            >
                              入脑
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              )}
            </div>
          </div>
        )}

        {tab === 'knowledge' && (
          <div className="crypto-section">
            {kbNotice && <div className="crypto-banner warn">{kbNotice}</div>}
            <div className="card-panel">
              <h3>币圈知识</h3>
              <p style={{ fontSize: 13, color: 'var(--muted)' }}>
                集中沉淀币圈情报分析、行情归因、24h 预测与实际走向偏差复盘，不再散落于外部模块。
              </p>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 6 }}>
                <input
                  className="input-box"
                  style={{ flex: 1, minWidth: 200 }}
                  placeholder="检索币圈知识与复盘教训（例如：BTC 降息 预测偏差）…"
                  value={kbQuery}
                  onChange={e => setKbQuery(e.target.value)}
                  onKeyDown={e => { if (e.key === 'Enter') void handleKbRecall(); }}
                />
                <button type="button" className="btn-outline" disabled={busy || !kbQuery.trim()} onClick={() => void handleKbRecall()}>
                  检索召回
                </button>
              </div>
              {kbRecallText && (
                <pre style={{ margin: '8px 0 0', padding: 10, borderRadius: 8, background: 'var(--panel-soft)', fontSize: 13, whiteSpace: 'pre-wrap', maxHeight: 180, overflowY: 'auto' }}>
                  {kbRecallText}
                </pre>
              )}

              <details className="knowledge-add-form">
                <summary>录入分析结论</summary>
                <div className="knowledge-add-fields">
                <input
                  className="input-box"
                  placeholder="结论标题（例如：FOMC 决议前 BTC 波动率放大规律）"
                  value={kbTitle}
                  onChange={e => setKbTitle(e.target.value)}
                />
                <div style={{ display: 'flex', gap: 8 }}>
                  <input
                    className="input-box"
                    style={{ flex: 1 }}
                    placeholder="详细分析逻辑、触发条件与验证结论"
                    value={kbContent}
                    onChange={e => setKbContent(e.target.value)}
                  />
                  <button
                    type="button"
                    className="btn-primary"
                    disabled={busy || !kbTitle.trim() || !kbContent.trim()}
                    onClick={() => void handleAddCryptoKb()}
                  >
                    写入币圈知识
                  </button>
                </div>
                </div>
              </details>
            </div>

            {cryptoGraph.entities.length > 0 && (
              <div className="card-panel">
                <h3>币圈知识图谱 ({cryptoGraph.entities.length} 节点 · {cryptoGraph.relations.length} 条关系)</h3>
                {(() => {
                  const nodes = cryptoGraph.entities.slice(0, 24);
                  const w = 720;
                  const h = 320;
                  const cx = w / 2;
                  const cy = h / 2;
                  const posMap = new Map(
                    nodes.map((ent, idx) => {
                      if (idx === 0) return [ent.id, { x: cx, y: cy, ent }];
                      const angle = ((idx - 1) / Math.max(1, nodes.length - 1)) * Math.PI * 2;
                      const rx = idx % 2 === 0 ? 250 : 145;
                      const ry = idx % 2 === 0 ? 120 : 85;
                      return [ent.id, { x: cx + Math.cos(angle) * rx, y: cy + Math.sin(angle) * ry, ent }];
                    }),
                  );
                  return (
                    <div style={{ width: '100%', overflow: 'auto', borderRadius: 10, border: '1px solid var(--line-soft)', background: 'var(--bg)' }}>
                      <svg viewBox={`0 0 ${w} ${h}`} style={{ width: '100%', height: 300, display: 'block' }}>
                        {cryptoGraph.relations.map(rel => {
                          const from = posMap.get(rel.fromEntityId);
                          const to = posMap.get(rel.toEntityId);
                          if (!from || !to) return null;
                          return (
                            <g key={rel.id}>
                              <line x1={from.x} y1={from.y} x2={to.x} y2={to.y} stroke="var(--amber)" strokeOpacity="0.45" strokeWidth="1.4" />
                              <text x={(from.x + to.x) / 2} y={(from.y + to.y) / 2 - 4} textAnchor="middle" fontSize="9.5" fill="var(--muted)">
                                {rel.relationType}
                              </text>
                            </g>
                          );
                        })}
                        {[...posMap.values()].map(({ x, y, ent }) => (
                          <g key={ent.id} transform={`translate(${x}, ${y})`}>
                            <circle r={14} fill="#d97706" stroke="var(--panel)" strokeWidth="2" />
                            <text y={26} textAnchor="middle" fontSize="11" fontWeight="600" fill="var(--ink)">
                              {ent.name.length > 12 ? `${ent.name.slice(0, 12)}…` : ent.name}
                            </text>
                          </g>
                        ))}
                      </svg>
                    </div>
                  );
                })()}
              </div>
            )}

            <div className="card-panel">
              <h3>已沉淀币圈知识与对比教训 ({cryptoEntries.length})</h3>
              {cryptoEntries.length === 0 ? (
                <div style={{ color: 'var(--muted)', fontSize: 13 }}>
                  暂无币圈知识条目，可在「预测 vs 实际对比」或「情报与来源」页签中一键沉淀。
                </div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  {cryptoEntries.slice(0, 50).map(entry => (
                    <div key={entry.id} className="hmr-row">
                      <div className="hmr-row-top">
                        <b>{entry.title}</b>
                        <span className="badge-soft">{entry.kind} · {fmtTime(entry.updatedAt)}</span>
                      </div>
                      <div style={{ fontSize: 13, color: 'var(--ink-2)', whiteSpace: 'pre-wrap' }}>
                        {entry.content}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Evidence viewer modal */}
      {evidenceIds && (
        <div className="modal-backdrop" onClick={() => setEvidenceIds(null)}>
          <div className="modal-card" onClick={e => e.stopPropagation()}>
            <div className="modal-head">
              <h3>判断依据原文 ({evidenceRows.length})</h3>
              <button type="button" className="btn-outline" onClick={() => setEvidenceIds(null)}>关闭</button>
            </div>
            <div className="modal-body">
              {evidenceRows.length === 0 ? (
                <div style={{ color: 'var(--muted)' }}>未在当前报告找到匹配证据</div>
              ) : (
                evidenceRows.map(ev => {
                  const href = safeHref(ev.url);
                  return (
                    <div key={ev.id} className="hmr-row">
                      <div className="hmr-row-top">
                        {href ? <a href={href} target="_blank" rel="noreferrer" className="link-btn">{ev.title}</a> : <b>{ev.title}</b>}
                        <span className="badge-soft">{fmtTime(ev.at)}</span>
                      </div>
                      <div style={{ fontSize: 13, whiteSpace: 'pre-wrap', color: 'var(--ink-2)' }}>{ev.text}</div>
                    </div>
                  );
                })
              )}
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
