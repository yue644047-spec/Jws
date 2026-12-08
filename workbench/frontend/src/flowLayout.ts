import type { FlowEdge, FlowNode } from '../../shared/director.ts';

export const NODE_WIDTH = 248;
export const NODE_HEIGHT = 112;
export const GAP_X = 88;
export const GAP_Y = 56;
export const PAD = 40;

export type FlowDirection = 'LR' | 'TD';

export interface NodePosition {
  x: number;
  y: number;
}

export interface FlowLayoutResult {
  positions: Record<string, NodePosition>;
  layers: Record<string, number>;
  width: number;
  height: number;
}

export interface EdgeCurve {
  startX: number;
  startY: number;
  endX: number;
  endY: number;
  midX: number;
  midY: number;
  path: string;
}

/**
 * Compute deterministic layered DAG coordinates using longest-path topological depths.
 * Isolated nodes or broken edges safely fall back to layer 0 without infinite loops.
 */
export function computeFlowLayout(
  nodes: FlowNode[],
  edges: FlowEdge[],
  direction: FlowDirection = 'LR',
): FlowLayoutResult {
  if (nodes.length === 0) {
    return {
      positions: {},
      layers: {},
      width: PAD * 2 + NODE_WIDTH,
      height: PAD * 2 + NODE_HEIGHT,
    };
  }

  const nodeIds = new Set(nodes.map(n => n.id));
  const incoming = new Map<string, string[]>();
  const outgoing = new Map<string, string[]>();
  const inDegree = new Map<string, number>();

  for (const node of nodes) {
    incoming.set(node.id, []);
    outgoing.set(node.id, []);
    inDegree.set(node.id, 0);
  }

  for (const edge of edges) {
    if (!nodeIds.has(edge.from) || !nodeIds.has(edge.to) || edge.from === edge.to) continue;
    outgoing.get(edge.from)!.push(edge.to);
    incoming.get(edge.to)!.push(edge.from);
    inDegree.set(edge.to, (inDegree.get(edge.to) ?? 0) + 1);
  }

  const layers: Record<string, number> = {};
  const queue: string[] = [];
  for (const node of nodes) {
    if ((inDegree.get(node.id) ?? 0) === 0) {
      layers[node.id] = 0;
      queue.push(node.id);
    }
  }

  const visited = new Set<string>();
  while (queue.length > 0) {
    const id = queue.shift()!;
    if (visited.has(id)) continue;
    visited.add(id);

    const preds = incoming.get(id) ?? [];
    let layer = 0;
    for (const p of preds) {
      layer = Math.max(layer, (layers[p] ?? 0) + 1);
    }
    layers[id] = layer;

    for (const next of outgoing.get(id) ?? []) {
      const nextLayer = Math.max(layers[next] ?? 0, layer + 1);
      layers[next] = nextLayer;
      const deg = (inDegree.get(next) ?? 0) - 1;
      inDegree.set(next, deg);
      if (deg <= 0) {
        queue.push(next);
      }
    }
  }

  for (const node of nodes) {
    if (layers[node.id] === undefined) {
      layers[node.id] = 0;
    }
  }

  const buckets = new Map<number, FlowNode[]>();
  let maxLayer = 0;
  for (const node of nodes) {
    const layer = layers[node.id] ?? 0;
    maxLayer = Math.max(maxLayer, layer);
    const list = buckets.get(layer) ?? [];
    list.push(node);
    buckets.set(layer, list);
  }

  let maxCountInLayer = 1;
  for (const list of buckets.values()) {
    maxCountInLayer = Math.max(maxCountInLayer, list.length);
  }

  const positions: Record<string, NodePosition> = {};
  if (direction === 'LR') {
    const totalCrossHeight = maxCountInLayer * NODE_HEIGHT + Math.max(0, maxCountInLayer - 1) * GAP_Y;
    for (let layer = 0; layer <= maxLayer; layer++) {
      const list = buckets.get(layer) ?? [];
      const groupHeight = list.length * NODE_HEIGHT + Math.max(0, list.length - 1) * GAP_Y;
      const startY = PAD + (totalCrossHeight - groupHeight) / 2;
      list.forEach((node, idx) => {
        positions[node.id] = {
          x: PAD + layer * (NODE_WIDTH + GAP_X),
          y: Math.round(startY + idx * (NODE_HEIGHT + GAP_Y)),
        };
      });
    }
    return {
      positions,
      layers,
      width: PAD * 2 + (maxLayer + 1) * NODE_WIDTH + maxLayer * GAP_X,
      height: PAD * 2 + totalCrossHeight,
    };
  }

  const totalCrossWidth = maxCountInLayer * NODE_WIDTH + Math.max(0, maxCountInLayer - 1) * GAP_X;
  for (let layer = 0; layer <= maxLayer; layer++) {
    const list = buckets.get(layer) ?? [];
    const groupWidth = list.length * NODE_WIDTH + Math.max(0, list.length - 1) * GAP_X;
    const startX = PAD + (totalCrossWidth - groupWidth) / 2;
    list.forEach((node, idx) => {
      positions[node.id] = {
        x: Math.round(startX + idx * (NODE_WIDTH + GAP_X)),
        y: PAD + layer * (NODE_HEIGHT + GAP_Y),
      };
    });
  }

  return {
    positions,
    layers,
    width: PAD * 2 + totalCrossWidth,
    height: PAD * 2 + (maxLayer + 1) * NODE_HEIGHT + maxLayer * GAP_Y,
  };
}

export function computeEdgeCurve(
  fromPos: NodePosition,
  toPos: NodePosition,
  direction: FlowDirection = 'LR',
): EdgeCurve {
  if (direction === 'LR') {
    const startX = fromPos.x + NODE_WIDTH;
    const startY = fromPos.y + NODE_HEIGHT / 2;
    const endX = toPos.x;
    const endY = toPos.y + NODE_HEIGHT / 2;
    const dx = Math.max(40, Math.abs(endX - startX) * 0.5);
    const c1x = startX + dx;
    const c1y = startY;
    const c2x = endX - dx;
    const c2y = endY;
    return {
      startX,
      startY,
      endX,
      endY,
      midX: (startX + endX) / 2,
      midY: (startY + endY) / 2,
      path: `M ${startX} ${startY} C ${c1x} ${c1y}, ${c2x} ${c2y}, ${endX} ${endY}`,
    };
  }

  const startX = fromPos.x + NODE_WIDTH / 2;
  const startY = fromPos.y + NODE_HEIGHT;
  const endX = toPos.x + NODE_WIDTH / 2;
  const endY = toPos.y;
  const dy = Math.max(36, Math.abs(endY - startY) * 0.5);
  const c1x = startX;
  const c1y = startY + dy;
  const c2x = endX;
  const c2y = endY - dy;
  return {
    startX,
    startY,
    endX,
    endY,
    midX: (startX + endX) / 2,
    midY: (startY + endY) / 2,
    path: `M ${startX} ${startY} C ${c1x} ${c1y}, ${c2x} ${c2y}, ${endX} ${endY}`,
  };
}

function escapeXml(value: string): string {
  return value
    .replace(/&/gu, '&amp;')
    .replace(/</gu, '&lt;')
    .replace(/>/gu, '&gt;')
    .replace(/"/gu, '&quot;');
}

const STATUS_COLOR_HEX: Record<string, string> = {
  completed: '#10b981',
  running: '#3b82f6',
  reviewing: '#8b5cf6',
  stale: '#f59e0b',
  blocked: '#ef4444',
  queued: '#6366f1',
  pending: '#94a3b8',
};

export function buildFlowSvgMarkup(
  flowTitle: string,
  nodes: FlowNode[],
  edges: FlowEdge[],
  positions: Record<string, NodePosition>,
  direction: FlowDirection = 'LR',
): string {
  let maxX = PAD * 2 + NODE_WIDTH;
  let maxY = PAD * 2 + NODE_HEIGHT;
  for (const node of nodes) {
    const pos = positions[node.id];
    if (!pos) continue;
    maxX = Math.max(maxX, pos.x + NODE_WIDTH + PAD);
    maxY = Math.max(maxY, pos.y + NODE_HEIGHT + PAD);
  }
  const width = Math.ceil(maxX);
  const height = Math.ceil(maxY + 24);

  const edgeSvg = edges
    .map(edge => {
      const fromPos = positions[edge.from];
      const toPos = positions[edge.to];
      if (!fromPos || !toPos) return '';
      const curve = computeEdgeCurve(fromPos, toPos, direction);
      const label = edge.label
        ? `<text x="${curve.midX}" y="${curve.midY - 6}" text-anchor="middle" font-size="11" fill="#64748b">${escapeXml(edge.label)}</text>`
        : '';
      return `<path d="${curve.path}" fill="none" stroke="#94a3b8" stroke-width="2" marker-end="url(#jws-arrow)" />${label}`;
    })
    .join('');

  const nodeSvg = nodes
    .map(node => {
      const pos = positions[node.id];
      if (!pos) return '';
      const accent = STATUS_COLOR_HEX[node.status] ?? '#94a3b8';
      const title = escapeXml(node.title.slice(0, 22));
      const agent = escapeXml(node.assignedAgentId || 'dev-builtin');
      const status = escapeXml(node.status);
      return [
        `<g transform="translate(${pos.x},${pos.y + 20})">`,
        `<rect width="${NODE_WIDTH}" height="${NODE_HEIGHT}" rx="10" fill="#ffffff" stroke="#cbd5e1" stroke-width="1.5" />`,
        `<rect width="6" height="${NODE_HEIGHT}" rx="3" fill="${accent}" />`,
        `<text x="16" y="28" font-size="13" font-weight="600" fill="#0f172a">${title}</text>`,
        `<text x="16" y="52" font-size="11" fill="#475569">岗位: ${agent}</text>`,
        `<text x="16" y="74" font-size="11" fill="#64748b">状态: ${status} · 验收 ${String(node.acceptanceCriteria.length)} 条</text>`,
        `</g>`,
      ].join('');
    })
    .join('');

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" font-family="Segoe UI, Microsoft YaHei UI, sans-serif">`,
    `<defs><marker id="jws-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M 0 1 L 10 5 L 0 9 z" fill="#94a3b8" /></marker></defs>`,
    `<rect width="${width}" height="${height}" fill="#f8fafc" />`,
    `<text x="${PAD}" y="26" font-size="14" font-weight="700" fill="#0f172a">${escapeXml(flowTitle)}</text>`,
    edgeSvg,
    nodeSvg,
    `</svg>`,
  ].join('\n');
}
