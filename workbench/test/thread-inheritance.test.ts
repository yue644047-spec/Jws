import test from 'node:test';
import assert from 'node:assert/strict';
import { buildAncestorChain, MAX_INHERITED_ANCESTOR_DEPTH } from '../frontend/src/threadInheritance.ts';
import type { PipelineThread } from '../frontend/src/types.ts';

/** 只关心 id / parentId / title，其余字段用最小占位值。 */
function makeThread(id: string, parentId: string | null, title = id): PipelineThread {
  return { id, parentId, title } as unknown as PipelineThread;
}

/** 生成 depth 层链：root(1) → 2 → 3 … → depth，返回全部线程与最深线程 id。 */
function buildChain(depth: number): { threads: PipelineThread[]; leafId: string } {
  const threads: PipelineThread[] = [];
  for (let i = 1; i <= depth; i += 1) {
    threads.push(makeThread(`t${i}`, i === 1 ? null : `t${i - 1}`));
  }
  return { threads, leafId: `t${depth}` };
}

test('祖先链按由远到近排列，直接父级在最后', () => {
  const { threads, leafId } = buildChain(4);
  const { chain, omitted } = buildAncestorChain(threads, leafId);
  assert.equal(omitted, 0);
  assert.deepEqual(chain.map(t => t.id), ['t1', 't2', 't3']);
});

test('超过软上限时保留最近的层并报告被省略的更早层数', () => {
  // 15 层会话树 → 14 个祖先；保留最近 12 层，省略最远 2 层（t1、t2）。
  const depth = MAX_INHERITED_ANCESTOR_DEPTH + 3;
  const { threads, leafId } = buildChain(depth);
  const { chain, omitted } = buildAncestorChain(threads, leafId);
  assert.equal(chain.length, MAX_INHERITED_ANCESTOR_DEPTH);
  assert.equal(omitted, depth - 1 - MAX_INHERITED_ANCESTOR_DEPTH);
  // 保留的是最近的 12 层：t3 … t14，直接父级仍在末尾。
  assert.equal(chain[0].id, 't3');
  assert.equal(chain[chain.length - 1].id, `t${depth - 1}`);
});

test('自引用与环不会导致死循环', () => {
  const self = makeThread('a', 'a');
  assert.deepEqual(buildAncestorChain([self], 'a'), { chain: [], omitted: 0 });

  const cyclic = [makeThread('a', 'b'), makeThread('b', 'a')];
  const result = buildAncestorChain(cyclic, 'a');
  assert.equal(result.chain.length, 1);
  assert.equal(result.chain[0].id, 'b');
});

test('缺失父级或未知会话返回空链', () => {
  const threads = [makeThread('a', 'missing')];
  assert.deepEqual(buildAncestorChain(threads, 'a'), { chain: [], omitted: 0 });
  assert.deepEqual(buildAncestorChain(threads, null), { chain: [], omitted: 0 });
  assert.deepEqual(buildAncestorChain(threads, 'ghost'), { chain: [], omitted: 0 });
});
