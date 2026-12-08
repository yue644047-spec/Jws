import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildFlowSvgMarkup,
  computeEdgeCurve,
  computeFlowLayout,
  NODE_HEIGHT,
  NODE_WIDTH,
} from '../frontend/src/flowLayout.ts';
import type { FlowEdge, FlowNode } from '../shared/director.ts';

function makeNode(id: string, title = id, status: FlowNode['status'] = 'pending'): FlowNode {
  return {
    id,
    title,
    plainSummary: `${title} summary`,
    inputs: [],
    outputs: [],
    acceptanceCriteria: ['check 1'],
    budgetLimitUsd: 1,
    timeoutMs: 60_000,
    assignedAgentId: 'dev-builtin',
    status,
    artifactIds: [],
    retryCount: 0,
  };
}

test('computeFlowLayout arranges single, parallel diamond DAG, and isolated nodes cleanly in LR and TD', () => {
  // 1) Diamond DAG: A -> (B, C) -> D + isolated node E
  const nodes = [
    makeNode('A', '需求冻结', 'completed'),
    makeNode('B', '核心逻辑', 'running'),
    makeNode('C', '前端界面', 'stale'),
    makeNode('D', '集成验收', 'pending'),
    makeNode('E', '独立调研', 'pending'),
  ];
  const edges: FlowEdge[] = [
    { id: 'e1', from: 'A', to: 'B', label: '并行' },
    { id: 'e2', from: 'A', to: 'C', label: '并行' },
    { id: 'e3', from: 'B', to: 'D', label: '汇合' },
    { id: 'e4', from: 'C', to: 'D', label: '汇合' },
  ];

  const lr = computeFlowLayout(nodes, edges, 'LR');
  assert.equal(lr.layers.A, 0);
  assert.equal(lr.layers.B, 1);
  assert.equal(lr.layers.C, 1);
  assert.equal(lr.layers.D, 2);
  assert.equal(lr.layers.E, 0);

  // Horizontal ordering left-to-right: A < B/C < D
  assert.ok(lr.positions.A!.x < lr.positions.B!.x);
  assert.equal(lr.positions.B!.x, lr.positions.C!.x);
  assert.ok(lr.positions.B!.x < lr.positions.D!.x);
  // Layer 0 nodes (A and E) must not overlap vertically
  assert.ok(Math.abs(lr.positions.A!.y - lr.positions.E!.y) >= NODE_HEIGHT);
  // Layer 1 nodes (B and C) must not overlap vertically
  assert.ok(Math.abs(lr.positions.B!.y - lr.positions.C!.y) >= NODE_HEIGHT);

  const curveLr = computeEdgeCurve(lr.positions.A!, lr.positions.B!, 'LR');
  assert.equal(curveLr.startX, lr.positions.A!.x + NODE_WIDTH);
  assert.equal(curveLr.endX, lr.positions.B!.x);
  assert.ok(curveLr.path.startsWith('M '));

  // Top-down ordering: A < B/C < D vertically
  const td = computeFlowLayout(nodes, edges, 'TD');
  assert.ok(td.positions.A!.y < td.positions.B!.y);
  assert.equal(td.positions.B!.y, td.positions.C!.y);
  assert.ok(td.positions.B!.y < td.positions.D!.y);
  assert.ok(Math.abs(td.positions.B!.x - td.positions.C!.x) >= NODE_WIDTH);

  const curveTd = computeEdgeCurve(td.positions.A!, td.positions.B!, 'TD');
  assert.equal(curveTd.startY, td.positions.A!.y + NODE_HEIGHT);
  assert.equal(curveTd.endY, td.positions.B!.y);

  // Export SVG contains title, nodes, and edge labels
  const svg = buildFlowSvgMarkup('Zombie 并行研发流', nodes, edges, lr.positions, 'LR');
  assert.ok(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg"'));
  assert.ok(svg.includes('Zombie 并行研发流'));
  assert.ok(svg.includes('需求冻结'));
  assert.ok(svg.includes('并行'));
  assert.ok(svg.includes('</svg>'));
});

test('computeFlowLayout handles empty node list gracefully', () => {
  const empty = computeFlowLayout([], [], 'LR');
  assert.deepEqual(empty.positions, {});
  assert.ok(empty.width > 0 && empty.height > 0);
});
