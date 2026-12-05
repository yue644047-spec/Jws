import { useEffect, useState } from 'react';
import { hubApi, studioApi } from '../api';
import type { BrainEntry, BrainGraphSubgraph, BrainStats, DomainPackSpec, TrafficSummary, TunerPolicy } from '../types';

type BrainTab = 'overview' | 'memory' | 'budget';

export function BrainControlView() {
  const [activeTab, setActiveTab] = useState<BrainTab>('overview');
  const [stats, setStats] = useState<BrainStats | null>(null);
  const [traffic, setTraffic] = useState<TrafficSummary | null>(null);
  const [entries, setEntries] = useState<BrainEntry[]>([]);
  const [graph, setGraph] = useState<BrainGraphSubgraph>({ entities: [], relations: [] });
  const [domains, setDomains] = useState<DomainPackSpec[]>([]);
  const [policies, setPolicies] = useState<TunerPolicy[]>([]);
  const [scopeTab, setScopeTab] = useState<'all' | 'global' | 'domain' | 'project'>('all');
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const [cmdText, setCmdText] = useState('');
  const [cmdReply, setCmdReply] = useState<string | null>(null);

  const [recallQuery, setRecallQuery] = useState('');
  const [recallResult, setRecallResult] = useState<string | null>(null);
  const [showAddForm, setShowAddForm] = useState(false);

  const [newScopeType, setNewScopeType] = useState<'global' | 'domain' | 'project'>('global');
  const [newScopeId, setNewScopeId] = useState('Jws');
  const [newKind, setNewKind] = useState<'lesson' | 'preference' | 'knowledge' | 'fact'>('lesson');
  const [newTitle, setNewTitle] = useState('');
  const [newContent, setNewContent] = useState('');

  const [dailyLimitInput, setDailyLimitInput] = useState('');
  const [threadLimitInput, setThreadLimitInput] = useState('');

  const loadAll = async (scope: 'all' | 'global' | 'domain' | 'project' = scopeTab) => {
    const results = await Promise.allSettled([
      hubApi.brainStats(),
      studioApi.getTraffic(),
      hubApi.brainEntries(scope === 'all' ? {} : { scopeType: scope }),
      hubApi.brainGraph(scope === 'all' ? {} : { scopeType: scope }),
      studioApi.listDomains(),
      studioApi.listTunerPolicies(),
    ]);

    const errors: string[] = [];
    if (results[0].status === 'fulfilled') setStats(results[0].value);
    else errors.push(`大脑统计: ${results[0].reason instanceof Error ? results[0].reason.message : '加载失败'}`);

    if (results[1].status === 'fulfilled') {
      const tr = results[1].value;
      setTraffic(tr);
      setDailyLimitInput(String(tr.dailyTokenLimit));
      setThreadLimitInput(String(tr.budget.threadTokenLimit));
    } else errors.push(`流量监控: ${results[1].reason instanceof Error ? results[1].reason.message : '加载失败'}`);

    if (results[2].status === 'fulfilled') setEntries(results[2].value.entries);
    else errors.push(`知识列表: ${results[2].reason instanceof Error ? results[2].reason.message : '加载失败'}`);

    if (results[3].status === 'fulfilled') setGraph(results[3].value);
    if (results[4].status === 'fulfilled') setDomains(results[4].value.domains);
    if (results[5].status === 'fulfilled') setPolicies(results[5].value.policies);

    if (errors.length > 0) {
      setNotice(`部分接口暂不可用：${errors.join('；')}`);
    }
  };

  useEffect(() => {
    void loadAll(scopeTab);
  }, [scopeTab]);

  const handleBackfill = async () => {
    setBusy(true);
    setNotice(null);
    try {
      const res = await hubApi.brainBackfill();
      setNotice(`历史回溯完成：扫描 ${res.scanned} 个文件，新入脑 ${res.ingested} 个，跳过 ${res.skippedUnchanged} 个`);
      await loadAll();
    } catch (err) {
      setNotice(err instanceof Error ? err.message : '历史回溯失败');
    } finally {
      setBusy(false);
    }
  };

  const handlePromote = async (entryId: string) => {
    setBusy(true);
    try {
      await hubApi.brainPromote(entryId, 'global');
      setNotice('已升格至共同记忆 (global)');
      await loadAll();
    } catch (err) {
      setNotice(err instanceof Error ? err.message : '升格失败');
    } finally {
      setBusy(false);
    }
  };

  const handleAddMemory = async () => {
    if (!newTitle.trim() || !newContent.trim()) return;
    setBusy(true);
    setNotice(null);
    try {
      await hubApi.brainRemember({
        scopeType: newScopeType,
        scopeId: newScopeType === 'global' ? 'global' : newScopeId.trim() || 'Jws',
        kind: newKind,
        title: newTitle.trim(),
        content: newContent.trim(),
      });
      setNewTitle('');
      setNewContent('');
      setShowAddForm(false);
      setNotice('已写入知识大脑并建立索引');
      await loadAll();
    } catch (err) {
      setNotice(err instanceof Error ? err.message : '写入知识失败');
    } finally {
      setBusy(false);
    }
  };

  const handleRecall = async () => {
    const q = recallQuery.trim();
    if (!q) return;
    setBusy(true);
    try {
      const res = await hubApi.brainRecall({ query: q, projectId: 'Jws', domainId: 'code', graphHops: 2 });
      setRecallResult(res.contextText || '未命中匹配知识。');
    } catch (err) {
      setRecallResult(err instanceof Error ? err.message : '检索失败');
    } finally {
      setBusy(false);
    }
  };

  const handleCommandSubmit = async () => {
    const text = cmdText.trim();
    if (!text) return;
    setBusy(true);
    setCmdReply(null);
    try {
      const res = await hubApi.sendCommand({ device: 'web', modality: 'text', text });
      setCmdReply(`[${res.intent} · ${res.domains.join(' → ')}] ${res.summary}`);
      setCmdText('');
      await loadAll();
    } catch (err) {
      setCmdReply(err instanceof Error ? err.message : '指令执行失败');
    } finally {
      setBusy(false);
    }
  };

  const handleSaveBudget = async () => {
    const daily = Number(dailyLimitInput);
    const thread = Number(threadLimitInput);
    if (!Number.isFinite(daily) || daily < 1000 || !Number.isFinite(thread) || thread < 1000) {
      setNotice('请输入有效的 Token 上限（不小于 1000）');
      return;
    }
    setBusy(true);
    try {
      const res = await studioApi.updateTrafficBudget({ dailyTokenLimit: daily, threadTokenLimit: thread });
      setTraffic(res.summary);
      setNotice('流量预算配置已更新');
    } catch (err) {
      setNotice(err instanceof Error ? err.message : '更新预算失败');
    } finally {
      setBusy(false);
    }
  };

  const handleRollback = async (domainId: string) => {
    setBusy(true);
    try {
      const res = await studioApi.rollbackTunerPolicy(domainId, '工作台手动回滚');
      setNotice(`已将 ${domainId} 策略回滚至 v${res.restored.version}`);
      await loadAll();
    } catch (err) {
      setNotice(err instanceof Error ? err.message : '回滚失败');
    } finally {
      setBusy(false);
    }
  };

  const entityNameMap = new Map(graph.entities.map(e => [e.id, e.name]));

  const inputStyle = {
    padding: '8px 11px',
    borderRadius: 8,
    border: '1px solid var(--line)',
    background: 'var(--panel-soft)',
    color: 'var(--ink)',
    fontSize: 13,
    outline: 'none',
  };

  return (
    <section className="page-shell brain-page">
      <div className="brain-content">
        {/* 顶栏 */}
        <div className="page-header brain-header">
          <div>
            <h1>迭代中心</h1>
            <div style={{ fontSize: 13, color: 'var(--muted)', marginTop: 3 }}>
              指令、策略与使用预算
            </div>
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <button type="button" className="btn-outline" disabled={busy} onClick={() => void loadAll()}>
              刷新
            </button>
            <button type="button" className="btn-primary" disabled={busy} onClick={() => void handleBackfill()}>
              {busy ? '处理中…' : '历史数据入脑'}
            </button>
          </div>
        </div>

        {/* 4 项精简指标卡 */}
        <div className="brain-stats">
          <div className="brain-stat">
            <span style={{ fontSize: 13, color: 'var(--muted)' }}>记忆条目</span>
            <b className="mono" style={{ fontSize: 18 }}>{stats?.totalEntries ?? 0}</b>
          </div>
          <div className="brain-stat">
            <span style={{ fontSize: 13, color: 'var(--muted)' }}>图谱节点 / 边</span>
            <b className="mono" style={{ fontSize: 18 }}>
              {stats ? `${stats.totalEntities} / ${stats.totalRelations}` : '0 / 0'}
            </b>
          </div>
          <div className="brain-stat">
            <span style={{ fontSize: 13, color: 'var(--muted)' }}>微调策略 / 领域</span>
            <b className="mono" style={{ fontSize: 18 }}>{policies.length} / {domains.length}</b>
          </div>
          <div className="brain-stat">
            <span style={{ fontSize: 13, color: 'var(--muted)' }}>今日 Token</span>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <b className="mono" style={{ fontSize: 18 }}>
                {traffic ? traffic.todayTokens.toLocaleString() : '—'}
              </b>
              {traffic && (
                <span
                  className={`dot ${traffic.budgetExceeded ? 'err' : traffic.warningTriggered ? 'warn' : 'ok'}`}
                  title={traffic.budgetExceeded ? '已触预算熔断' : '预算正常'}
                />
              )}
            </div>
          </div>
        </div>

        {/* 3 个清晰导航 Tab */}
        <div className="section-tabs" style={{ display: 'flex' }}>
          {([
            ['overview', '指令与策略'],
            ['memory', `知识大脑 (${stats?.totalEntries ?? 0})`],
            ['budget', '流量与预算'],
          ] as const).map(([id, label]) => (
            <button
              key={id}
              type="button"
              aria-current={activeTab === id ? 'page' : undefined}
              onClick={() => setActiveTab(id)}
            >
              {label}
            </button>
          ))}
        </div>

        {notice && (
          <div className="msg-card" style={{ padding: '10px 14px', fontSize: 13, borderColor: 'var(--blue)', flexShrink: 0 }}>
            {notice}
          </div>
        )}

        {/* Tab 1: 指令与策略 */}
        {activeTab === 'overview' && (
          <>
            <div className="msg-card" style={{ padding: 16, display: 'flex', flexDirection: 'column', gap: 10, flexShrink: 0 }}>
              <div style={{ fontWeight: 600, fontSize: 13.5 }}>统一指令入口</div>
              <div style={{ display: 'flex', gap: 8 }}>
                <input
                  type="text"
                  value={cmdText}
                  onChange={e => setCmdText(e.target.value)}
                  onKeyDown={e => { if (e.key === 'Enter') void handleCommandSubmit(); }}
                  placeholder="一句话查记忆、建提醒或派发跨领域迭代任务…"
                  style={{ ...inputStyle, flex: 1 }}
                />
                <button type="button" className="btn-primary" disabled={busy || !cmdText.trim()} onClick={() => void handleCommandSubmit()}>
                  执行
                </button>
              </div>
              {cmdReply && (
                <div style={{ padding: '8px 10px', borderRadius: 8, background: 'var(--panel-soft)', fontSize: 13, color: 'var(--ink-2)' }}>
                  {cmdReply}
                </div>
              )}
            </div>

            <div className="brain-panels">
              <div className="msg-card" style={{ padding: 16, flexShrink: 0 }}>
                <div style={{ fontWeight: 600, fontSize: 13.5, marginBottom: 10 }}>在线微调策略（Eval Gate）</div>
                {policies.length === 0 ? (
                  <div style={{ fontSize: 13, color: 'var(--muted)' }}>暂无演化策略，完成任务或纠正反馈后自动生成。</div>
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                    {policies.slice(0, 8).map(p => (
                      <div
                        key={p.id}
                        style={{
                          padding: '9px 11px',
                          borderRadius: 8,
                          border: '1px solid var(--line)',
                          display: 'flex',
                          justifyContent: 'space-between',
                          alignItems: 'center',
                          gap: 8,
                        }}
                      >
                        <div>
                          <div style={{ fontWeight: 600, fontSize: 13 }}>
                            {p.domainId} · v{p.version}
                            <span className="badge-soft" style={{ marginLeft: 6 }}>{p.status}</span>
                          </div>
                          <div style={{ color: 'var(--muted)', fontSize: 13, marginTop: 2 }}>{p.reason}</div>
                        </div>
                        {p.status === 'active' && p.version > 1 && (
                          <button type="button" className="btn-outline" disabled={busy} onClick={() => void handleRollback(p.domainId)}>
                            回滚
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="msg-card" style={{ padding: 16, flexShrink: 0 }}>
                <div style={{ fontWeight: 600, fontSize: 13.5, marginBottom: 10 }}>已挂载领域包 ({domains.length})</div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  {domains.map(d => (
                    <div key={d.id} style={{ padding: '8px 11px', borderRadius: 8, border: '1px solid var(--line)' }}>
                      <div style={{ fontWeight: 600, fontSize: 13 }}>
                        {d.name} <span className="mono" style={{ color: 'var(--muted)', fontWeight: 400 }}>({d.id})</span>
                      </div>
                      <div style={{ color: 'var(--muted)', fontSize: 13, marginTop: 2 }}>{d.description}</div>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          </>
        )}

        {/* Tab 2: 知识大脑 */}
        {activeTab === 'memory' && (
          <div className="msg-card" style={{ padding: 16, display: 'flex', flexDirection: 'column', gap: 12, flexShrink: 0 }}>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
              <input
                type="text"
                value={recallQuery}
                onChange={e => setRecallQuery(e.target.value)}
                onKeyDown={e => { if (e.key === 'Enter') void handleRecall(); }}
                placeholder="GraphRAG 召回检索（输入关键词按回车）…"
                style={{ ...inputStyle, flex: 1, minWidth: 220 }}
              />
              <button type="button" className="btn-outline" disabled={busy || !recallQuery.trim()} onClick={() => void handleRecall()}>
                检索
              </button>
              <button type="button" className="btn-primary" onClick={() => setShowAddForm(v => !v)}>
                {showAddForm ? '收起录入' : '+ 录入记忆'}
              </button>
            </div>

            {recallResult && (
              <pre style={{ margin: 0, padding: 11, borderRadius: 8, background: 'var(--panel-soft)', fontSize: 13, whiteSpace: 'pre-wrap', maxHeight: 200, overflowY: 'auto' }}>
                {recallResult}
              </pre>
            )}

            {showAddForm && (
              <div style={{ padding: 12, borderRadius: 10, border: '1px solid var(--line)', background: 'var(--panel-soft)', display: 'flex', flexDirection: 'column', gap: 8 }}>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  <select value={newScopeType} onChange={e => setNewScopeType(e.target.value as 'global' | 'domain' | 'project')} style={inputStyle}>
                    <option value="global">共同记忆 (global)</option>
                    <option value="domain">功能域 (domain)</option>
                    <option value="project">项目域 (project)</option>
                  </select>
                  {newScopeType !== 'global' && (
                    <input
                      type="text"
                      value={newScopeId}
                      onChange={e => setNewScopeId(e.target.value)}
                      placeholder={newScopeType === 'domain' ? 'code / docs / ops' : '项目名'}
                      style={{ ...inputStyle, width: 150 }}
                    />
                  )}
                  <select value={newKind} onChange={e => setNewKind(e.target.value as 'lesson' | 'preference' | 'knowledge' | 'fact')} style={inputStyle}>
                    <option value="lesson">教训 (lesson)</option>
                    <option value="preference">偏好 (preference)</option>
                    <option value="knowledge">知识 (knowledge)</option>
                    <option value="fact">事实 (fact)</option>
                  </select>
                </div>
                <input
                  type="text"
                  value={newTitle}
                  onChange={e => setNewTitle(e.target.value)}
                  placeholder="标题（例如：Windows spawn 需通过 cmd.exe）"
                  style={inputStyle}
                />
                <div style={{ display: 'flex', gap: 8 }}>
                  <input
                    type="text"
                    value={newContent}
                    onChange={e => setNewContent(e.target.value)}
                    placeholder="规则或事实正文"
                    style={{ ...inputStyle, flex: 1 }}
                  />
                  <button type="button" className="btn-primary" disabled={busy || !newTitle.trim() || !newContent.trim()} onClick={() => void handleAddMemory()}>
                    写入
                  </button>
                </div>
              </div>
            )}

            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              {(['all', 'global', 'domain', 'project'] as const).map(tab => (
                <button
                  key={tab}
                  type="button"
                  className={scopeTab === tab ? 'btn-primary' : 'btn-outline'}
                  style={{ height: 26, fontSize: 13 }}
                  onClick={() => setScopeTab(tab)}
                >
                  {tab === 'all' ? '全部' : tab === 'global' ? `共同记忆 (${stats?.byScope.global ?? 0})` : tab === 'domain' ? `功能域 (${stats?.byScope.domain ?? 0})` : `项目域 (${stats?.byScope.project ?? 0})`}
                </button>
              ))}
            </div>

            {entries.length === 0 ? (
              <div style={{ fontSize: 13, color: 'var(--muted)', padding: '12px 0' }}>当前作用域暂无知识条目。</div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8, maxHeight: 380, overflowY: 'auto' }}>
                {entries.slice(0, 40).map(e => (
                  <div key={e.id} style={{ padding: '10px 12px', borderRadius: 8, border: '1px solid var(--line)', fontSize: 13 }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                      <div style={{ fontWeight: 600 }}>
                        <span className="badge-soft" style={{ marginRight: 6 }}>{e.scopeType}:{e.scopeId}</span>
                        <span className="badge-soft" style={{ marginRight: 6 }}>{e.kind}</span>
                        {e.title}
                      </div>
                      {e.scopeType === 'project' && e.kind === 'lesson' && (
                        <button type="button" className="btn-outline" style={{ height: 24, fontSize: 13 }} disabled={busy} onClick={() => void handlePromote(e.id)}>
                          升格全局
                        </button>
                      )}
                    </div>
                    <div style={{ color: 'var(--muted)', marginTop: 4, whiteSpace: 'pre-wrap', fontSize: 13 }}>
                      {e.content.slice(0, 200)}{e.content.length > 200 ? '…' : ''}
                    </div>
                  </div>
                ))}
              </div>
            )}

            {graph.relations.length > 0 && (
              <details style={{ borderTop: '1px solid var(--line-soft)', paddingTop: 10 }}>
                <summary style={{ cursor: 'pointer', fontSize: 13, fontWeight: 600, color: 'var(--muted)' }}>
                  查看知识图谱关系脉络（前 {Math.min(12, graph.relations.length)} 条）
                </summary>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 8 }}>
                  {graph.relations.slice(0, 12).map(rel => (
                    <span key={rel.id} className="badge-soft">
                      {entityNameMap.get(rel.fromEntityId) ?? '?'} → {rel.relationType} → {entityNameMap.get(rel.toEntityId) ?? '?'}
                    </span>
                  ))}
                </div>
              </details>
            )}
          </div>
        )}

        {/* Tab 3: 流量与预算 */}
        {activeTab === 'budget' && (
          <div className="msg-card" style={{ padding: 16, display: 'flex', flexDirection: 'column', gap: 12, flexShrink: 0 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <span style={{ fontWeight: 600, fontSize: 14 }}>
                全局流量与预算控制 {traffic ? `(${traffic.dayKey})` : ''}
              </span>
              {traffic && (
                <span
                  className="badge-soft"
                  style={{
                    color: traffic.budgetExceeded ? 'var(--red)' : traffic.warningTriggered ? 'var(--amber)' : 'var(--green)',
                  }}
                >
                  {traffic.budgetExceeded ? '已触预算熔断' : traffic.warningTriggered ? '预算预警 (>80%)' : '运行正常'}
                </span>
              )}
            </div>

            {traffic ? (
              <>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 10, fontSize: 13 }}>
                  <div>今日用量：<b className="mono">{traffic.todayTokens.toLocaleString()}</b> / {traffic.dailyTokenLimit.toLocaleString()}</div>
                  <div>今日调用：<b className="mono">{traffic.todayCalls}</b> 次</div>
                  <div>当前速率：<b className="mono">{traffic.rpmCurrent} / {traffic.rpmLimit}</b> RPM</div>
                  <div>单线程上限：<b className="mono">{traffic.budget.threadTokenLimit.toLocaleString()}</b></div>
                </div>
                <div style={{ height: 8, borderRadius: 999, background: 'var(--panel-soft)', overflow: 'hidden' }}>
                  <div
                    style={{
                      width: `${Math.min(100, Math.round(traffic.todayUsageRatio * 100))}%`,
                      height: '100%',
                      background: traffic.budgetExceeded ? 'var(--red)' : traffic.warningTriggered ? 'var(--amber)' : 'var(--green)',
                      transition: 'width 0.25s ease',
                    }}
                  />
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', fontSize: 13, paddingTop: 4 }}>
                  <span style={{ color: 'var(--muted)' }}>每日上限</span>
                  <input type="number" value={dailyLimitInput} onChange={e => setDailyLimitInput(e.target.value)} style={{ ...inputStyle, width: 130 }} />
                  <span style={{ color: 'var(--muted)' }}>单线程上限</span>
                  <input type="number" value={threadLimitInput} onChange={e => setThreadLimitInput(e.target.value)} style={{ ...inputStyle, width: 130 }} />
                  <button type="button" className="btn-primary" disabled={busy} onClick={() => void handleSaveBudget()}>
                    保存配置
                  </button>
                </div>
              </>
            ) : (
              <div style={{ fontSize: 13, color: 'var(--muted)' }}>暂未获取到流量数据，请点击右上角刷新。</div>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
