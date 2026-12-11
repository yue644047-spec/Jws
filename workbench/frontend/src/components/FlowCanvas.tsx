import { useEffect, useMemo, useRef, useState } from 'react';
import type {
  AgentManifest,
  FlowGraph,
  FlowNodeEditablePatch,
} from '../../../shared/director';
import {
  buildFlowSvgMarkup,
  computeEdgeCurve,
  computeFlowLayout,
  NODE_HEIGHT,
  NODE_WIDTH,
  type FlowDirection,
  type NodePosition,
} from '../flowLayout';

export interface FlowCanvasProps {
  flow: FlowGraph;
  agents: AgentManifest[];
  statusLabels: Record<string, string>;
  busy?: boolean;
  onAddEdge: (fromId: string, toId: string, label?: string) => Promise<void> | void;
  onRemoveEdge: (edgeId: string) => Promise<void> | void;
  onUpdateNode: (nodeId: string, patch: FlowNodeEditablePatch) => Promise<void> | void;
  onAddBranchFrom: (parentNodeIds: string[]) => void;
  onPropagateStale: (nodeId: string) => Promise<void> | void;
}

export function FlowCanvas({
  flow,
  agents,
  statusLabels,
  busy = false,
  onAddEdge,
  onRemoveEdge,
  onUpdateNode,
  onAddBranchFrom,
  onPropagateStale,
}: FlowCanvasProps) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const [direction, setDirection] = useState<FlowDirection>('LR');
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState<{ x: number; y: number }>({ x: 16, y: 16 });
  const zoomRef = useRef(zoom);
  const panRef = useRef(pan);
  zoomRef.current = zoom;
  panRef.current = pan;
  const [customPositions, setCustomPositions] = useState<Record<string, NodePosition>>({});
  const [selectedNodeId, setSelectedNodeId] = useState<string>('');
  const [editMode, setEditMode] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [connectMode, setConnectMode] = useState(false);
  const [connectFromId, setConnectFromId] = useState<string | null>(null);

  const [editTitle, setEditTitle] = useState('');
  const [editSummary, setEditSummary] = useState('');

  const dragStateRef = useRef<
    | { kind: 'pan'; startClientX: number; startClientY: number; startPanX: number; startPanY: number }
    | { kind: 'node'; nodeId: string; startClientX: number; startClientY: number; startX: number; startY: number; moved: boolean }
    | null
  >(null);

  const autoLayout = useMemo(
    () => computeFlowLayout(flow.nodes, flow.edges, direction),
    [flow.nodes, flow.edges, direction],
  );

  const positions = useMemo(() => {
    const merged: Record<string, NodePosition> = {};
    for (const node of flow.nodes) {
      merged[node.id] = customPositions[node.id] ?? autoLayout.positions[node.id] ?? { x: 40, y: 40 };
    }
    return merged;
  }, [flow.nodes, customPositions, autoLayout.positions]);

  const stageBounds = useMemo(() => {
    let w = autoLayout.width;
    let h = autoLayout.height;
    for (const node of flow.nodes) {
      const p = positions[node.id];
      if (!p) continue;
      w = Math.max(w, p.x + NODE_WIDTH + 64);
      h = Math.max(h, p.y + NODE_HEIGHT + 64);
    }
    return { width: w, height: h };
  }, [autoLayout.width, autoLayout.height, flow.nodes, positions]);

  useEffect(() => {
    setCustomPositions({});
    setConnectFromId(null);
    setSelectedNodeId(prev => (flow.nodes.some(n => n.id === prev) ? prev : ''));
  }, [flow.id, direction]);

  const selectedNode = useMemo(
    () => flow.nodes.find(n => n.id === selectedNodeId) ?? null,
    [flow.nodes, selectedNodeId],
  );

  useEffect(() => {
    if (selectedNode) {
      setEditTitle(selectedNode.title);
      setEditSummary(selectedNode.plainSummary);
    }
  }, [selectedNode?.id, selectedNode?.title, selectedNode?.plainSummary]);

  const fitBoundsToViewport = (boundsWidth: number, boundsHeight: number) => {
    const el = viewportRef.current;
    if (!el || el.clientWidth <= 0 || el.clientHeight <= 0) {
      setZoom(1);
      setPan({ x: 16, y: 16 });
      return;
    }
    const vw = el.clientWidth;
    const vh = el.clientHeight;
    const ratio = Math.min(1.05, Math.max(0.28, Math.min((vw - 24) / boundsWidth, (vh - 24) / boundsHeight)));
    const nextZoom = Number(ratio.toFixed(2));
    setZoom(nextZoom);
    setPan({
      x: Math.max(12, Math.round((vw - boundsWidth * nextZoom) / 2)),
      y: Math.max(12, Math.round((vh - boundsHeight * nextZoom) / 2)),
    });
  };

  useEffect(() => {
    fitBoundsToViewport(stageBounds.width, stageBounds.height);
  }, [flow.id, flow.nodes.length, direction, expanded]);

  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const handleWheel = (e: WheelEvent) => {
      e.preventDefault();
      if (e.shiftKey || (Math.abs(e.deltaX) > Math.abs(e.deltaY) && !e.ctrlKey)) {
        const dx = e.shiftKey && e.deltaX === 0 ? e.deltaY : e.deltaX;
        const dy = e.shiftKey && e.deltaX === 0 ? 0 : e.deltaY;
        const nextPan = {
          x: Math.round(panRef.current.x - dx),
          y: Math.round(panRef.current.y - dy),
        };
        panRef.current = nextPan;
        setPan(nextPan);
        return;
      }

      if (Math.abs(e.deltaY) < 1) return;
      const rect = el.getBoundingClientRect();
      const cursorX = e.clientX - rect.left;
      const cursorY = e.clientY - rect.top;
      const prevZoom = zoomRef.current;
      const step = Math.min(0.16, Math.max(0.05, Math.abs(e.deltaY) * 0.0012));
      const nextZoom = Number(
        Math.min(1.8, Math.max(0.28, prevZoom + (e.deltaY < 0 ? step : -step))).toFixed(3),
      );
      if (nextZoom === prevZoom) return;
      const scaleRatio = nextZoom / prevZoom;
      const nextPan = {
        x: Math.round(cursorX - (cursorX - panRef.current.x) * scaleRatio),
        y: Math.round(cursorY - (cursorY - panRef.current.y) * scaleRatio),
      };
      zoomRef.current = nextZoom;
      panRef.current = nextPan;
      setZoom(nextZoom);
      setPan(nextPan);
    };
    el.addEventListener('wheel', handleWheel, { passive: false });
    return () => el.removeEventListener('wheel', handleWheel);
  }, []);

  const handleArrangeAndCenter = () => {
    setCustomPositions({});
    const fresh = computeFlowLayout(flow.nodes, flow.edges, direction);
    fitBoundsToViewport(fresh.width, fresh.height);
  };

  const handleExportSvg = () => {
    const markup = buildFlowSvgMarkup(flow.title, flow.nodes, flow.edges, positions, direction);
    const blob = new Blob([markup], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `${flow.title.replace(/[^\w\u4e00-\u9fff-]+/gu, '_')}-v${String(flow.version)}.svg`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  };

  const handleNodeSelectOrConnect = (nodeId: string) => {
    if (connectMode || connectFromId) {
      if (!connectFromId) {
        setConnectFromId(nodeId);
        setSelectedNodeId(nodeId);
        return;
      }
      if (connectFromId === nodeId) {
        setConnectFromId(null);
        return;
      }
      const from = connectFromId;
      setConnectFromId(null);
      setConnectMode(false);
      void onAddEdge(from, nodeId, '依赖推进');
      return;
    }
    setSelectedNodeId(prev => (prev === nodeId ? '' : nodeId));
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragStateRef.current;
    if (!drag) return;
    const dx = e.clientX - drag.startClientX;
    const dy = e.clientY - drag.startClientY;
    if (drag.kind === 'pan') {
      setPan({ x: drag.startPanX + dx, y: drag.startPanY + dy });
      return;
    }
    if (Math.abs(dx) > 3 || Math.abs(dy) > 3) {
      drag.moved = true;
    }
    setCustomPositions(prev => ({
      ...prev,
      [drag.nodeId]: {
        x: Math.max(12, Math.round(drag.startX + dx / zoom)),
        y: Math.max(12, Math.round(drag.startY + dy / zoom)),
      },
    }));
  };

  const handlePointerUp = () => {
    dragStateRef.current = null;
  };

  const agentById = useMemo(() => {
    const map = new Map<string, AgentManifest>();
    for (const a of agents) {
      map.set(a.id, a);
    }
    return map;
  }, [agents]);

  const agentNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const a of agents) {
      map.set(a.id, a.name);
    }
    return map;
  }, [agents]);

  const selectedHasDownstream = useMemo(
    () => (selectedNode ? flow.edges.some(e => e.from === selectedNode.id) : false),
    [flow.edges, selectedNode],
  );

  return (
    <div className="flow-canvas-wrap">
      <div className="flow-canvas-toolbar">
        <div className="flow-toolbar-group">
          <button type="button" className="director-btn-ghost" onClick={handleArrangeAndCenter}>
            整理居中
          </button>
          <button
            type="button"
            className="director-btn-ghost"
            onClick={() => setDirection(d => (d === 'LR' ? 'TD' : 'LR'))}
          >
            {direction === 'LR' ? '纵向视图' : '横向视图'}
          </button>
          <button
            type="button"
            className={editMode ? 'director-btn-primary' : 'director-btn-ghost'}
            onClick={() => {
              setEditMode(v => {
                if (v) {
                  setConnectMode(false);
                  setConnectFromId(null);
                }
                return !v;
              });
            }}
          >
            {editMode ? '完成微调' : '微调'}
          </button>
          <button
            type="button"
            className={expanded ? 'director-btn-primary' : 'director-btn-ghost'}
            onClick={() => setExpanded(v => !v)}
          >
            {expanded ? '默认高度' : '大画布'}
          </button>
        </div>

        {editMode && (
          <div className="flow-toolbar-group">
            <button
              type="button"
              className={connectMode || connectFromId ? 'director-btn-primary' : 'director-btn-ghost'}
              disabled={busy || flow.nodes.length < 2}
              onClick={() => {
                if (connectMode || connectFromId) {
                  setConnectMode(false);
                  setConnectFromId(null);
                } else {
                  setConnectMode(true);
                  setConnectFromId(selectedNodeId || null);
                }
              }}
            >
              {connectFromId
                ? '点目标节点连线'
                : connectMode
                  ? '点起点节点'
                  : '连线'}
            </button>

            <button
              type="button"
              className="director-btn-primary"
              disabled={busy}
              onClick={() => onAddBranchFrom(selectedNode ? [selectedNode.id] : [])}
            >
              + 加节点
            </button>

            <button type="button" className="director-btn-ghost" onClick={handleExportSvg}>
              导出 SVG
            </button>

            <div className="flow-zoom-box">
              <button
                type="button"
                className="director-btn-ghost"
                onClick={() => setZoom(z => Math.max(0.28, Number((z - 0.1).toFixed(2))))}
              >
                -
              </button>
              <span>{Math.round(zoom * 100)}%</span>
              <button
                type="button"
                className="director-btn-ghost"
                onClick={() => setZoom(z => Math.min(1.6, Number((z + 0.1).toFixed(2))))}
              >
                +
              </button>
            </div>
          </div>
        )}
      </div>

      <div
        ref={viewportRef}
        className={`flow-canvas-viewport${expanded ? ' expanded' : ''}`}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerLeave={handlePointerUp}
        onPointerDown={e => {
          if (e.target !== e.currentTarget && !(e.target as HTMLElement).dataset.panSurface) return;
          dragStateRef.current = {
            kind: 'pan',
            startClientX: e.clientX,
            startClientY: e.clientY,
            startPanX: pan.x,
            startPanY: pan.y,
          };
        }}
      >
        <div className="flow-canvas-hint">滚轮缩放 · Shift+滚轮平移 · 拖拽画布</div>
        <div
          className="flow-canvas-stage"
          data-pan-surface="1"
          style={{
            width: stageBounds.width,
            height: stageBounds.height,
            transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
            transformOrigin: '0 0',
          }}
        >
          <svg
            className="flow-canvas-svg"
            width={stageBounds.width}
            height={stageBounds.height}
            data-pan-surface="1"
          >
            <defs>
              <marker id="flow-arrow-default" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                <path d="M 0 1 L 10 5 L 0 9 z" fill="currentColor" />
              </marker>
            </defs>

            {flow.edges.map(edge => {
              const fromPos = positions[edge.from];
              const toPos = positions[edge.to];
              if (!fromPos || !toPos) return null;
              const toNode = flow.nodes.find(n => n.id === edge.to);
              const curve = computeEdgeCurve(fromPos, toPos, direction);
              const edgeState =
                toNode?.status === 'running' || toNode?.status === 'reviewing'
                  ? 'active'
                  : toNode?.status === 'stale'
                    ? 'stale'
                    : toNode?.status === 'blocked'
                      ? 'blocked'
                      : toNode?.status === 'completed'
                        ? 'done'
                        : 'idle';

              return (
                <g key={edge.id} className={`flow-edge-group ${edgeState}`}>
                  <path
                    d={curve.path}
                    className={`flow-edge-path ${edgeState}`}
                    markerEnd="url(#flow-arrow-default)"
                  />
                  <g
                    className="flow-edge-mid"
                    transform={`translate(${curve.midX}, ${curve.midY})`}
                    onPointerDown={e => e.stopPropagation()}
                  >
                    {edge.label && (
                      <text className="flow-edge-label" y={-10} textAnchor="middle">
                        {edge.label}
                      </text>
                    )}
                    {editMode && (
                      <g
                        className="flow-edge-delete"
                        onClick={() => {
                          if (!busy) void onRemoveEdge(edge.id);
                        }}
                      >
                        <circle r="9" />
                        <text y="3.5" textAnchor="middle">×</text>
                      </g>
                    )}
                  </g>
                </g>
              );
            })}
          </svg>

          {flow.nodes.map(node => {
            const pos = positions[node.id] ?? { x: 40, y: 40 };
            const isSelected = selectedNodeId === node.id;
            const isConnectOrigin = connectFromId === node.id;
            const agentObj = agentById.get(node.assignedAgentId || 'dev-builtin');
            const roleLabel = agentObj?.name ?? (node.assignedAgentId || '开发 Agent');
            const trackLabel = !agentObj
              ? '工程轨'
              : !agentObj.permissionCap.canWriteCode
                ? agentObj.category === 'qa'
                  ? '只读验收'
                  : '只读规划'
                : '工程轨';
            const nodeSkills = (node.requiredSkills && node.requiredSkills.length > 0 ? node.requiredSkills : agentObj?.skills) ?? [];
            return (
              <div
                key={node.id}
                className={`flow-node ${node.status}${isSelected ? ' selected' : ''}${isConnectOrigin ? ' connect-origin' : ''}`}
                style={{ left: pos.x, top: pos.y, width: NODE_WIDTH, height: NODE_HEIGHT }}
                onPointerDown={e => {
                  e.stopPropagation();
                  dragStateRef.current = {
                    kind: 'node',
                    nodeId: node.id,
                    startClientX: e.clientX,
                    startClientY: e.clientY,
                    startX: pos.x,
                    startY: pos.y,
                    moved: false,
                  };
                }}
                onClick={e => {
                  e.stopPropagation();
                  handleNodeSelectOrConnect(node.id);
                }}
              >
                <div className={`flow-node-accent ${node.status}`} />
                <div className="flow-node-body">
                  <div className="flow-node-top">
                    <strong title={node.title}>{node.title}</strong>
                    <span className={`director-badge ${node.status}`}>
                      {statusLabels[node.status] ?? node.status}
                    </span>
                  </div>
                  <div className="flow-node-role" title={`${trackLabel} · ${roleLabel}`}>
                    [{trackLabel}] {roleLabel}
                  </div>
                  {nodeSkills.length > 0 && (
                    <div className="flow-node-skills" title={nodeSkills.join(', ')}>
                      {nodeSkills.slice(0, 2).map(sk => (
                        <span key={sk} className="flow-skill-chip">{sk}</span>
                      ))}
                      {nodeSkills.length > 2 && <span className="flow-skill-chip">+{String(nodeSkills.length - 2)}</span>}
                    </div>
                  )}
                </div>

                {editMode && (
                  <>
                    <button
                      type="button"
                      title="连接至此节点"
                      className={`flow-port flow-port-in ${direction}`}
                      onPointerDown={e => e.stopPropagation()}
                      onClick={e => {
                        e.stopPropagation();
                        if (connectFromId && connectFromId !== node.id) {
                          const from = connectFromId;
                          setConnectFromId(null);
                          setConnectMode(false);
                          void onAddEdge(from, node.id, '依赖推进');
                        }
                      }}
                    />
                    <button
                      type="button"
                      title="从此节点拉出连线"
                      className={`flow-port flow-port-out ${direction}`}
                      onPointerDown={e => e.stopPropagation()}
                      onClick={e => {
                        e.stopPropagation();
                        setConnectMode(true);
                        setConnectFromId(node.id);
                        setSelectedNodeId(node.id);
                      }}
                    >
                      +
                    </button>
                  </>
                )}
              </div>
            );
          })}
        </div>
      </div>

      {selectedNode && (
        <div className="flow-node-inspector">
          <div className="flow-inspector-head">
            <div className="flow-readonly-summary">
              <strong>{selectedNode.title}</strong>
              <span className="director-role-chip">
                {agentNameById.get(selectedNode.assignedAgentId || 'dev-builtin') ?? (selectedNode.assignedAgentId || '开发 Agent')}
              </span>
              <span className="flow-inspector-metrics">
                验收 {selectedNode.acceptanceCriteria.length} 条 · 修复 {selectedNode.retryCount} 轮 · 产物 {selectedNode.artifactIds.length}
              </span>
            </div>
            <button
              type="button"
              className="flow-inspector-close"
              title="收起节点详情"
              aria-label="收起节点详情"
              onClick={() => setSelectedNodeId('')}
            >
              ×
            </button>
          </div>

          {editMode ? (
            <div className="flow-inspector-row">
              <div className="flow-inspector-fields">
                <input
                  type="text"
                  value={editTitle}
                  disabled={busy}
                  placeholder="节点名称"
                  onChange={e => setEditTitle(e.target.value)}
                />
                <input
                  type="text"
                  value={editSummary}
                  disabled={busy}
                  placeholder="一句话目标说明"
                  onChange={e => setEditSummary(e.target.value)}
                />
                <select
                  value={selectedNode.assignedAgentId || 'dev-builtin'}
                  disabled={busy}
                  onChange={e => void onUpdateNode(selectedNode.id, { assignedAgentId: e.target.value })}
                >
                  {(agents.length > 0
                    ? agents
                    : [{ id: selectedNode.assignedAgentId || 'dev-builtin', name: selectedNode.assignedAgentId || '开发 Agent' }]
                  ).map(ag => (
                    <option key={ag.id} value={ag.id}>
                      {ag.name}
                    </option>
                  ))}
                </select>
              </div>

              <div className="flow-inspector-actions">
                <button
                  type="button"
                  className="director-btn-primary"
                  disabled={busy || !editTitle.trim()}
                  onClick={() =>
                    void onUpdateNode(selectedNode.id, {
                      title: editTitle.trim(),
                      plainSummary: editSummary.trim(),
                    })
                  }
                >
                  保存节点信息
                </button>
                <button
                  type="button"
                  className="director-btn-ghost"
                  disabled={busy}
                  onClick={() => onAddBranchFrom([selectedNode.id])}
                >
                  + 分出下游节点
                </button>
                {selectedHasDownstream && (
                  <button
                    type="button"
                    className="director-btn-ghost"
                    disabled={busy}
                    onClick={() => void onPropagateStale(selectedNode.id)}
                  >
                    标记下游待重估
                  </button>
                )}
              </div>
            </div>
          ) : (
            <div className="flow-inspector-row">
              <span className="flow-readonly-desc">{selectedNode.plainSummary}</span>
              {selectedHasDownstream && (
                <button
                  type="button"
                  className="director-btn-ghost"
                  disabled={busy}
                  onClick={() => void onPropagateStale(selectedNode.id)}
                >
                  标记下游待重估
                </button>
              )}
            </div>
          )}

          {((selectedNode.requiredSkills && selectedNode.requiredSkills.length > 0
            ? selectedNode.requiredSkills
            : agentById.get(selectedNode.assignedAgentId || 'dev-builtin')?.skills) ?? []
          ).length > 0 && (
            <div className="flow-inspector-criteria">
              <span>技能包：</span>
              {((selectedNode.requiredSkills && selectedNode.requiredSkills.length > 0
                ? selectedNode.requiredSkills
                : agentById.get(selectedNode.assignedAgentId || 'dev-builtin')?.skills) ?? []
              ).map(sk => (
                <span key={sk} className="flow-skill-chip">{sk}</span>
              ))}
            </div>
          )}

          <div className="flow-inspector-criteria">
            <span>验收标准：</span>
            {selectedNode.acceptanceCriteria.map((c, idx) => (
              <span key={idx} className="director-mem-tag">{c}</span>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
