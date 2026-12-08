import type { PipelineThread } from './types.ts';

/**
 * 单次继承最多向上总结的母会话层数（软上限）。
 * 必须与 workbench/server/studio.ts 的 MAX_INHERITED_ANCESTOR_DEPTH 保持一致；
 * 这里只用于在界面上展示"被省略的层数"，不参与继承决策。
 */
export const MAX_INHERITED_ANCESTOR_DEPTH = 12;

export interface AncestorChain {
  /** 祖先链，由远到近，最后一个元素是直接父级。 */
  chain: PipelineThread[];
  /** 超出软上限、本次不会被继承的更早层数。 */
  omitted: number;
}

/** 沿 parentId 逐层上溯，带环检测，与后端 collectAncestors 的取舍规则一致。 */
export function buildAncestorChain(
  threads: PipelineThread[],
  threadId: string | null | undefined,
  maxDepth: number = MAX_INHERITED_ANCESTOR_DEPTH,
): AncestorChain {
  const chain: PipelineThread[] = [];
  if (!threadId) return { chain, omitted: 0 };
  const byId = new Map(threads.map(t => [t.id, t]));
  const seen = new Set<string>([threadId]);
  const current = byId.get(threadId);
  let cursor = current?.parentId ?? null;
  let omitted = 0;
  while (cursor && !seen.has(cursor)) {
    seen.add(cursor);
    const node = byId.get(cursor);
    if (!node) break;
    if (chain.length < maxDepth) chain.unshift(node);
    else omitted += 1;
    cursor = node.parentId ?? null;
  }
  return { chain, omitted };
}
