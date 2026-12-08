import type { StageId, StageRecord } from './types.ts';

/**
 * 开发阶段可能由 DeepSeek 或 Trae Agent 承担。
 * 凡需要「找到开发阶段」的地方一律走这里，不要硬编码单一 id：
 * 换开发 agent 后，产物归属、证据收集和跳过逻辑都必须跟着变。
 */
export type DevStageId = 'deepseek_dev' | 'trae_dev';

export const DEV_STAGE_IDS: readonly DevStageId[] = ['deepseek_dev', 'trae_dev'];

export function isDevStageId(id: StageId | string | null | undefined): id is DevStageId {
  return id === 'deepseek_dev' || id === 'trae_dev';
}

/** 从阶段表里取出本轮实际使用的开发阶段 id；没有则回退到 DeepSeek。 */
export function devStageIdOf(stages: readonly Pick<StageRecord, 'id'>[]): DevStageId {
  return stages.some(stage => stage.id === 'trae_dev') ? 'trae_dev' : 'deepseek_dev';
}
