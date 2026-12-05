import { useEffect, useMemo, useState } from 'react';
import { hubApi, studioApi } from '../api';
import type { BrainEntry, BrainGraphSubgraph, BrainRecallResult, BrainStats, DomainPackSpec } from '../types';
import { KnowledgeReferences } from './KnowledgeReferences';

type BrainEntity = BrainGraphSubgraph['entities'][number];
type ScopeFilter = 'all' | 'global' | 'domain' | 'project' | `domain:${string}`;

interface PositionedNode {
  entity: BrainEntity;
  x: number;
  y: number;
  degree: number;
  color: string;
}

function entityColor(type: string, scopeType: string): string {
  if (type === 'coin' || type === 'asset') return 'var(--amber)';
  if (type === 'file') return 'var(--green)';
  if (type === 'project' || scopeType === 'project') return 'var(--blue)';
  if (type === 'domain' || scopeType === 'domain') return 'var(--purple)';
  return 'var(--ink-2)';
}

export function KnowledgeGraphView() {
  const [stats, setStats] = useState<BrainStats | null>(null);
  const [graph, setGraph] = useState<BrainGraphSubgraph>({ entities: [], relations: [] });
  const [entries, setEntries] = useState<BrainEntry[]>([]);
  const [domains, setDomains] = useState<DomainPackSpec[]>([]);
  const [scope, setScope] = useState<ScopeFilter>('all');
  const [search, setSearch] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [zoom, setZoom] = useState(1);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const [recallQuery, setRecallQuery] = useState('');
  const [recallResult, setRecallResult] = useState<BrainRecallResult | null>(null);
  const [recallError, setRecallError] = useState('');
  const [recallProject, setRecallProject] = useState('');
  const [recallDomain, setRecallDomain] = useState('ops');
  const [showAdd, setShowAdd] = useState(false);
  const [newScopeType, setNewScopeType] = useState<'global' | 'domain' | 'project'>('global');
  const [newScopeId, setNewScopeId] = useState('Jws');
  const [newKind, setNewKind] = useState<'lesson' | 'preference' | 'knowledge' | 'fact'>('knowledge');
  const [newTitle, setNewTitle] = useState('');
  const [newContent, setNewContent] = useState('');

  const loadData = async (filter: ScopeFilter = scope) => {
    const query: { scopeType?: 'global' | 'domain' | 'project'; scopeId?: string } =
      filter === 'all'
        ? {}
        : filter.startsWith('domain:')
          ? { scopeType: 'domain', scopeId: filter.slice('domain:'.length) }
          : { scopeType: filter as 'global' | 'domain' | 'project' };

    try {
      const [statsRes, graphRes, entriesRes, domainsRes] = await Promise.all([
        hubApi.brainStats(),
        hubApi.brainGraph(query),
        hubApi.brainEntries(query),
        studioApi.listDomains().catch(() => ({ domains: [] })),
      ]);
      const isCryptoItem = (text: string, scopeId?: string, entityType?: string) => {
        if (scopeId === 'research.crypto') return true;
        if (entityType === 'coin' || entityType === 'asset') return true;
        return /^(BTC|ETH|ZEC|USDT|OKX|BLS|CPI|FOMC)$/iu.test(text.trim()) || /币圈|正式日预测与到期复盘/u.test(text);
      };

      const filteredEntities = graphRes.entities.filter(
        e => e.name.trim() !== '---' && !isCryptoItem(e.name, e.scopeId, e.entityType),
      );
      const entityIds = new Set(filteredEntities.map(e => e.id));
      const filteredRelations = graphRes.relations.filter(
        r => r.scopeId !== 'research.crypto' && entityIds.has(r.fromEntityId) && entityIds.has(r.toEntityId),
      );
      const filteredEntries = entriesRes.entries.filter(
        e => !isCryptoItem(`${e.title} ${e.tags.join(' ')}`, e.scopeId),
      );

      setStats(statsRes);
      setGraph({ entities: filteredEntities, relations: filteredRelations });
      setEntries(filteredEntries);
      if (domainsRes.domains.length > 0) {
        setDomains(domainsRes.domains.filter(d => d.id !== 'research.crypto'));
      }
      if (filteredEntities.length > 0 && !filteredEntities.some(e => e.id === selectedId)) {
        setSelectedId(filteredEntities[0].id);
      }
    } catch (err) {
      setNotice(err instanceof Error ? err.message : '加载知识图谱失败');
    }
  };

  useEffect(() => {
    void loadData(scope);
  }, [scope]);

  const handleBackfill = async () => {
    setBusy(true);
    setNotice(null);
    try {
      const res = await hubApi.brainBackfill();
      setNotice(`本批扫描 ${res.scanned} 个文件，导入或更新 ${res.ingested} 个，待下批 ${res.deferred ?? 0} 个，排除敏感 ${res.skippedSensitive ?? 0} 个。${res.errors.length ? ` ${res.errors.length} 个来源未导入：${res.errors.slice(0, 3).join('；')}` : ''}`);
      await loadData();
    } catch (err) {
      setNotice(err instanceof Error ? err.message : '历史回溯失败');
    } finally {
      setBusy(false);
    }
  };

  const handleRecall = async () => {
    const q = recallQuery.trim();
    if (!q) return;
    setBusy(true);
    setRecallError('');
    try {
      const res = await hubApi.brainRecall({ query: q, ...(recallProject ? { projectId: recallProject } : {}), ...(recallDomain ? { domainId: recallDomain } : {}), graphHops: 2 });
      setRecallResult(res);
    } catch (err) {
      setRecallResult(null); setRecallError(err instanceof Error ? err.message : '检索失败');
    } finally {
      setBusy(false);
    }
  };

  const handleAddMemory = async () => {
    if (!newTitle.trim() || !newContent.trim()) return;
    setBusy(true);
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
      setShowAdd(false);
      setNotice('已写入知识大脑并自动更新图谱节点与关系');
      await loadData();
    } catch (err) {
      setNotice(err instanceof Error ? err.message : '写入失败');
    } finally {
      setBusy(false);
    }
  };

  const handlePromote = async (entryId: string) => {
    setBusy(true);
    try {
      await hubApi.brainPromote(entryId, 'global');
      setNotice('已升格为共同记忆 (global)');
      await loadData();
    } catch (err) {
      setNotice(err instanceof Error ? err.message : '升格失败');
    } finally {
      setBusy(false);
    }
  };

  // 计算画布内可见节点与连线（按度数排序取前 48 个核心实体，保证图谱清晰不拥挤）
  const layout = useMemo(() => {
    const degreeMap = new Map<string, number>();
    for (const rel of graph.relations) {
      degreeMap.set(rel.fromEntityId, (degreeMap.get(rel.fromEntityId) ?? 0) + 1);
      degreeMap.set(rel.toEntityId, (degreeMap.get(rel.toEntityId) ?? 0) + 1);
    }
    const q = search.trim().toLowerCase();
    const sorted = [...graph.entities]
      .sort((a, b) => {
        const matchA = q && a.name.toLowerCase().includes(q) ? 1 : 0;
        const matchB = q && b.name.toLowerCase().includes(q) ? 1 : 0;
        if (matchA !== matchB) return matchB - matchA;
        return (degreeMap.get(b.id) ?? 0) - (degreeMap.get(a.id) ?? 0);
      })
      .slice(0, 48);

    const width = 820;
    const height = 520;
    const cx = width / 2;
    const cy = height / 2;

    const nodes: PositionedNode[] = sorted.map((entity, idx) => {
      const degree = degreeMap.get(entity.id) ?? 0;
      const color = entityColor(entity.entityType, entity.scopeType);
      if (idx === 0) {
        return { entity, x: cx, y: cy, degree, color };
      }
      const ring = idx <= 10 ? 1 : idx <= 26 ? 2 : 3;
      const ringStart = ring === 1 ? 1 : ring === 2 ? 11 : 27;
      const ringCount = ring === 1 ? Math.min(10, sorted.length - 1) : ring === 2 ? Math.min(16, sorted.length - 11) : Math.max(1, sorted.length - 27);
      const posInRing = idx - ringStart;
      const angle = (posInRing / Math.max(1, ringCount)) * Math.PI * 2 + ring * 0.45;
      const rx = ring === 1 ? 135 : ring === 2 ? 245 : 350;
      const ry = ring === 1 ? 100 : ring === 2 ? 175 : 225;
      return {
        entity,
        x: cx + Math.cos(angle) * rx,
        y: cy + Math.sin(angle) * ry,
        degree,
        color,
      };
    });

    const nodeMap = new Map(nodes.map(n => [n.entity.id, n]));
    const edges = graph.relations.filter(r => nodeMap.has(r.fromEntityId) && nodeMap.has(r.toEntityId));
    const minX = Math.min(cx, ...nodes.map(node => node.x));
    const maxX = Math.max(cx, ...nodes.map(node => node.x));
    const minY = Math.min(cy, ...nodes.map(node => node.y));
    const maxY = Math.max(cy, ...nodes.map(node => node.y));
    const viewWidth = Math.max(480, maxX - minX + 160);
    const viewHeight = Math.max(360, maxY - minY + 128);
    const viewBox = `${(minX + maxX - viewWidth) / 2} ${(minY + maxY - viewHeight) / 2} ${viewWidth} ${viewHeight}`;
    return { width, height, nodes, nodeMap, edges, viewBox };
  }, [graph, search]);

  const selectedNode = selectedId ? layout.nodeMap.get(selectedId) ?? null : null;
  const connectedIds = useMemo(() => {
    const set = new Set<string>();
    if (!selectedNode) return set;
    set.add(selectedNode.entity.id);
    for (const rel of layout.edges) {
      if (rel.fromEntityId === selectedNode.entity.id) set.add(rel.toEntityId);
      if (rel.toEntityId === selectedNode.entity.id) set.add(rel.fromEntityId);
    }
    return set;
  }, [selectedNode, layout.edges]);

  const relatedEdges = useMemo(() => {
    if (!selectedNode) return [];
    return graph.relations.filter(
      r => r.fromEntityId === selectedNode.entity.id || r.toEntityId === selectedNode.entity.id,
    );
  }, [selectedNode, graph.relations]);

  const relatedEntries = useMemo(() => {
    if (!selectedNode) return entries.slice(0, 20);
    const key = selectedNode.entity.name.toLowerCase();
    const matched = entries.filter(
      e => e.title.toLowerCase().includes(key) || e.content.toLowerCase().includes(key) || e.tags.some(t => t.toLowerCase().includes(key)),
    );
    return matched.length > 0 ? matched : entries.slice(0, 12);
  }, [selectedNode, entries]);

  const entityNameMap = useMemo(
    () => new Map(graph.entities.map(e => [e.id, e.name])),
    [graph.entities],
  );

  return (
    <section className="page-shell">
      <div className="page-header">
        <div>
          <h1>知识大脑</h1>
          <p>
            图谱节点 {stats?.totalEntities ?? graph.entities.length} 个 · 关系边 {stats?.totalRelations ?? graph.relations.length} 条 · 知识条目 {stats?.totalEntries ?? entries.length} 份
          </p>
        </div>
        <div className="page-actions">
          <button type="button" className="btn-outline" onClick={() => setShowAdd(v => !v)}>
            {showAdd ? '收起录入' : '+ 录入知识'}
          </button>
          <button type="button" className="btn-primary" disabled={busy} onClick={() => void handleBackfill()}>
            {busy ? '处理中…' : '历史数据入脑'}
          </button>
        </div>
      </div>

      <div className="crypto-scroll">
        {notice && <div className="crypto-banner warn">{notice}</div>}

        {/* 检索与作用域切换 */}
        <div className="card-panel" style={{ padding: 12, gap: 10 }}>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
            {([
              ['all', '全部图谱'],
              ['global', '共同记忆'],
              ['domain', '全部功能域'],
              ['project', '项目域'],
            ] as const).map(([id, label]) => (
              <button
                key={id}
                type="button"
                className={`file-pill${scope === id ? ' active' : ''}`}
                onClick={() => setScope(id)}
              >
                {label}
              </button>
            ))}
            <select
              className="select-mini"
              value={scope.startsWith('domain:') ? scope : ''}
              onChange={e => setScope((e.target.value || 'domain') as ScopeFilter)}
              title="按具体 Agent 领域切片查看图谱"
            >
              <option value="">按 Agent 领域切片…</option>
              {domains.map(d => (
                <option key={d.id} value={`domain:${d.id}`}>
                  {d.name} ({d.id})
                </option>
              ))}
            </select>
            <input
              className="input-box"
              style={{ flex: 1, minWidth: 180 }}
              placeholder="过滤高亮图谱节点…"
              value={search}
              onChange={e => setSearch(e.target.value)}
            />
            <input
              className="input-box"
              style={{ width: 220 }}
              placeholder="GraphRAG 召回检索…"
              value={recallQuery}
              onChange={e => setRecallQuery(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter') void handleRecall(); }}
            />
            <button type="button" className="btn-outline" disabled={busy || !recallQuery.trim()} onClick={() => void handleRecall()}>
              检索
            </button>
          </div>

          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', fontSize: 13 }}>
            <span>检索共同记忆与所选范围：</span>
            <select className="select-mini" aria-label="检索项目" value={recallProject} onChange={e => { setRecallProject(e.target.value); setRecallResult(null); }}>
              <option value="">不含项目资料</option>
              {(stats?.projects ?? []).map(project => <option key={project} value={project}>{project}</option>)}
            </select>
            <select className="select-mini" aria-label="检索领域" value={recallDomain} onChange={e => { setRecallDomain(e.target.value); setRecallResult(null); }}>
              <option value="">不含领域资料</option>
              {[...new Set(['ops', ...(stats?.domains ?? [])])].map(domain => <option key={domain} value={domain}>{domain === 'ops' ? '日常事项' : domain}</option>)}
            </select>
          </div>
          {recallError && <p role="alert" className="crypto-banner error">{recallError}</p>}
          {recallResult && <div>
            <p style={{ color: 'var(--muted)', fontSize: 13 }}>{recallResult.retrieval?.mode === 'semantic' ? '向量与词语检索' : '本地检索'}
              {recallResult.retrieval ? ` · 检查了 ${recallResult.retrieval.scannedEntries} 条资料` : ''}
              {recallResult.global.length + recallResult.domain.length + recallResult.project.length === 0 ? ' · 未命中匹配知识' : ''}</p>
            <KnowledgeReferences citations={[...recallResult.project, ...recallResult.domain, ...recallResult.global].flatMap(hit => hit.citation ? [hit.citation] : [])} />
            <details><summary>查看整理摘要</summary><pre style={{ margin: 0, padding: 10, fontSize: 13, whiteSpace: 'pre-wrap', maxHeight: 200, overflowY: 'auto' }}>{recallResult.contextText || '未命中匹配知识。'}</pre></details>
          </div>}

          {showAdd && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8, paddingTop: 8, borderTop: '1px solid var(--line-soft)' }}>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                <select className="select-mini" value={newScopeType} onChange={e => setNewScopeType(e.target.value as 'global' | 'domain' | 'project')}>
                  <option value="global">共同记忆 (global)</option>
                  <option value="domain">功能域 (domain)</option>
                  <option value="project">项目域 (project)</option>
                </select>
                {newScopeType !== 'global' && (
                  <input className="input-box" style={{ width: 150 }} value={newScopeId} onChange={e => setNewScopeId(e.target.value)} placeholder="作用域 ID" />
                )}
                <select className="select-mini" value={newKind} onChange={e => setNewKind(e.target.value as 'lesson' | 'preference' | 'knowledge' | 'fact')}>
                  <option value="knowledge">知识</option>
                  <option value="lesson">教训</option>
                  <option value="preference">偏好</option>
                  <option value="fact">事实</option>
                </select>
                <input className="input-box" style={{ flex: 1, minWidth: 200 }} placeholder="知识标题" value={newTitle} onChange={e => setNewTitle(e.target.value)} />
              </div>
              <div style={{ display: 'flex', gap: 8 }}>
                <input className="input-box" style={{ flex: 1 }} placeholder="详细内容" value={newContent} onChange={e => setNewContent(e.target.value)} />
                <button type="button" className="btn-primary" disabled={busy || !newTitle.trim() || !newContent.trim()} onClick={() => void handleAddMemory()}>
                  写入图谱
                </button>
              </div>
            </div>
          )}
        </div>

        {/* 图谱画布 + 节点详情面板 */}
        <div className="knowledge-layout">
          <div className="card-panel" style={{ padding: 12 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
              <span style={{ fontSize: 13, fontWeight: 600 }}>
                实体关系图谱（展示核心 {layout.nodes.length} 节点 / {layout.edges.length} 边）
              </span>
              <div style={{ display: 'flex', gap: 6, alignItems: 'center', fontSize: 13 }}>
                <button type="button" className="btn-outline" style={{ height: 24, padding: '0 8px' }} onClick={() => setZoom(z => Math.max(0.7, Number((z - 0.15).toFixed(2))))}>-</button>
                <span className="mono">{Math.round(zoom * 100)}%</span>
                <button type="button" className="btn-outline" style={{ height: 24, padding: '0 8px' }} onClick={() => setZoom(z => Math.min(1.6, Number((z + 0.15).toFixed(2))))}>+</button>
              </div>
            </div>

            {layout.nodes.length === 0 ? (
              <div style={{ padding: 48, textAlign: 'center', color: 'var(--muted)' }}>
                当前作用域暂无图谱节点，可点击右上角「历史数据入脑」或「+ 录入知识」。
              </div>
            ) : (
              <div style={{ width: '100%', height: 440, overflow: 'auto', borderRadius: 10, border: '1px solid var(--line-soft)', background: 'var(--bg)' }}>
                <svg
                  viewBox={layout.viewBox}
                  style={{ width: `${Math.round(zoom * 100)}%`, minWidth: '100%', height: 440 * zoom, display: 'block' }}
                  role="group"
                  aria-label="知识实体关系图，选择节点查看关联知识"
                >
                  <defs>
                    <marker id="kg-arrow" viewBox="0 0 10 10" refX="19" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
                      <path d="M 0 1 L 10 5 L 0 9 z" fill="var(--muted-2)" />
                    </marker>
                  </defs>

                  {layout.edges.map(rel => {
                    const from = layout.nodeMap.get(rel.fromEntityId);
                    const to = layout.nodeMap.get(rel.toEntityId);
                    if (!from || !to) return null;
                    const active = !selectedNode || (rel.fromEntityId === selectedNode.entity.id || rel.toEntityId === selectedNode.entity.id);
                    const mx = (from.x + to.x) / 2;
                    const my = (from.y + to.y) / 2;
                    return (
                      <g key={rel.id} opacity={active ? 0.9 : 0.16}>
                        <line
                          x1={from.x}
                          y1={from.y}
                          x2={to.x}
                          y2={to.y}
                          stroke={active && selectedNode ? 'var(--blue)' : 'var(--line)'}
                          strokeWidth={active && selectedNode ? 1.8 : 1.1}
                          markerEnd="url(#kg-arrow)"
                        />
                        {active && (
                          <text x={mx} y={my - 7} textAnchor="middle" fontSize="13" fill="var(--muted)">
                            {rel.relationType}
                          </text>
                        )}
                      </g>
                    );
                  })}

                  {layout.nodes.map(node => {
                    const isSel = selectedNode?.entity.id === node.entity.id;
                    const isConn = connectedIds.has(node.entity.id);
                    const dimmed = Boolean(selectedNode && !isConn);
                    const r = Math.min(24, 11 + Math.sqrt(node.degree + 1) * 3.2);
                    const label = node.entity.name.length > 14 ? `${node.entity.name.slice(0, 14)}…` : node.entity.name;
                    return (
                      <g
                        key={node.entity.id}
                        transform={`translate(${node.x}, ${node.y})`}
                        style={{ cursor: 'pointer', transition: 'opacity 0.15s ease' }}
                        opacity={dimmed ? 0.28 : 1}
                        onClick={() => setSelectedId(node.entity.id)}
                        role="button"
                        tabIndex={0}
                        aria-label={`查看知识节点：${node.entity.name}`}
                        onKeyDown={event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); setSelectedId(node.entity.id); } }}
                      >
                        {isSel && <circle r={r + 6} fill="none" stroke="var(--blue)" strokeWidth="2" strokeDasharray="3 2" />}
                        <circle
                          r={r}
                          fill={node.color}
                          stroke="var(--panel)"
                          strokeWidth="2"
                        />
                        <text
                          y={r + 13}
                          textAnchor="middle"
                          fontSize="18"
                          fontWeight={isSel ? 700 : 500}
                          fill="var(--ink)"
                        >
                          {label}
                        </text>
                      </g>
                    );
                  })}
                </svg>
              </div>
            )}

            <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', fontSize: 13, color: 'var(--muted)', marginTop: 8 }}>
              <span>● <b style={{ color: 'var(--blue)' }}>项目域</b></span>
              <span>● <b style={{ color: 'var(--purple)' }}>功能域</b></span>
              <span>● <b style={{ color: 'var(--amber)' }}>币种 / 资产</b></span>
              <span>● <b style={{ color: 'var(--green)' }}>代码文件</b></span>
              <span>● <b style={{ color: 'var(--ink-2)' }}>通用概念</b></span>
            </div>
          </div>

          {/* 选中节点详情与关联知识 */}
          <div className="card-panel" style={{ padding: 14, maxHeight: 590, overflowY: 'auto' }}>
            {selectedNode ? (
              <>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                  <h3 style={{ margin: 0 }}>{selectedNode.entity.name}</h3>
                  <span className="badge-soft">{selectedNode.entity.entityType} · {selectedNode.entity.scopeType}</span>
                </div>
                <div style={{ fontSize: 13, color: 'var(--muted)' }}>
                  关联度：{selectedNode.degree} 条关系 · 作用域：{selectedNode.entity.scopeId}
                </div>

                {relatedEdges.length > 0 && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 5, marginTop: 6 }}>
                    <div style={{ fontSize: 13, fontWeight: 600 }}>直接关系 ({relatedEdges.length})</div>
                    {relatedEdges.slice(0, 12).map(rel => (
                      <div key={rel.id} className="badge-soft" style={{ justifyContent: 'flex-start' }}>
                        {entityNameMap.get(rel.fromEntityId) ?? '?'} → <b>{rel.relationType}</b> → {entityNameMap.get(rel.toEntityId) ?? '?'}
                      </div>
                    ))}
                  </div>
                )}
              </>
            ) : (
              <h3>知识条目概览</h3>
            )}

            <div style={{ fontSize: 13, fontWeight: 600, marginTop: 8 }}>
              {selectedNode ? `相关知识条目 (${relatedEntries.length})` : `最新知识条目 (${relatedEntries.length})`}
            </div>
            {relatedEntries.length === 0 ? (
              <div style={{ fontSize: 13, color: 'var(--muted)' }}>暂无匹配的知识条目。</div>
            ) : (
              relatedEntries.map(e => (
                <div key={e.id} className="hmr-row">
                  <div className="hmr-row-top">
                    <b>{e.title}</b>
                    <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                      <span className="badge-soft">{e.kind}</span>
                      {e.scopeType === 'project' && e.kind === 'lesson' && (
                        <button type="button" className="btn-outline" style={{ height: 22, padding: '0 6px', fontSize: 13 }} onClick={() => void handlePromote(e.id)}>
                          升格全局
                        </button>
                      )}
                    </div>
                  </div>
                  <div style={{ fontSize: 13, color: 'var(--ink-2)', whiteSpace: 'pre-wrap' }}>
                    {e.content.slice(0, 200)}{e.content.length > 200 ? '…' : ''}
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
