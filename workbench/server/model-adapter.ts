import type { ModelCapabilityEntry } from '../shared/director.ts';
import type { StudioConfig } from './config.ts';
import { inspectToolAvailability, resolveDeepSeekCredentials } from './executables.ts';

export interface ModelCompatibilityRequirements {
  minContextWindow?: number;
  requiresTools?: boolean;
  requiresStreaming?: boolean;
  maxCostPer1kTokensUsd?: number;
  preferredOrder?: string[];
}

export interface ModelSelectionResult {
  selected: ModelCapabilityEntry | null;
  usedFallback: boolean;
  reason: string;
}

const DEFAULT_MODEL_PROFILES: Record<
  string,
  {
    provider: string;
    defaultModel: string;
    contextWindow: number;
    supportsTools: boolean;
    supportsStreaming: boolean;
    costPer1kTokensUsd: number;
  }
> = {
  deepseek: {
    provider: 'deepseek',
    defaultModel: 'deepseek-chat',
    contextWindow: 65536,
    supportsTools: true,
    supportsStreaming: true,
    costPer1kTokensUsd: 0.002,
  },
  codex: {
    provider: 'openai-codex',
    defaultModel: 'gpt-5-codex',
    contextWindow: 200000,
    supportsTools: true,
    supportsStreaming: true,
    costPer1kTokensUsd: 0.015,
  },
  antigravity: {
    provider: 'antigravity',
    defaultModel: 'gemini-3-pro',
    contextWindow: 200000,
    supportsTools: true,
    supportsStreaming: true,
    costPer1kTokensUsd: 0.01,
  },
  trae: {
    provider: 'trae',
    defaultModel: 'trae-cli',
    contextWindow: 128000,
    supportsTools: true,
    supportsStreaming: true,
    costPer1kTokensUsd: 0.008,
  },
};

export function inspectModelMatrix(
  config: StudioConfig,
  env: NodeJS.ProcessEnv = process.env,
): ModelCapabilityEntry[] {
  const tools = inspectToolAvailability(config, env);
  const dsCred = resolveDeepSeekCredentials(config, env);

  return tools.map((tool) => {
    const profile = DEFAULT_MODEL_PROFILES[tool.id] ?? {
      provider: tool.id,
      defaultModel: tool.id,
      contextWindow: 32768,
      supportsTools: false,
      supportsStreaming: true,
      costPer1kTokensUsd: 0.01,
    };
    const resolvedModel =
      tool.id === 'deepseek' ? (dsCred?.model ?? config.defaultModel ?? profile.defaultModel) : profile.defaultModel;
    return {
      id: tool.id,
      provider: profile.provider,
      model: resolvedModel,
      available: tool.available,
      contextWindow: profile.contextWindow,
      supportsTools: profile.supportsTools,
      supportsStreaming: profile.supportsStreaming,
      costPer1kTokensUsd: profile.costPer1kTokensUsd,
      reason: tool.reason ?? (tool.path ? `可用 (${tool.path})` : '可用'),
    };
  });
}

export function isModelCompatible(
  entry: ModelCapabilityEntry,
  requirements: ModelCompatibilityRequirements = {},
): { ok: boolean; mismatchReason?: string } {
  if (!entry.available) {
    return { ok: false, mismatchReason: entry.reason || '模型当前不可用' };
  }
  if (requirements.minContextWindow !== undefined && entry.contextWindow < requirements.minContextWindow) {
    return {
      ok: false,
      mismatchReason: `上下文窗口 ${entry.contextWindow} 小于所需 ${requirements.minContextWindow}`,
    };
  }
  if (requirements.requiresTools && !entry.supportsTools) {
    return { ok: false, mismatchReason: '模型不支持工具调用' };
  }
  if (requirements.requiresStreaming && !entry.supportsStreaming) {
    return { ok: false, mismatchReason: '模型不支持流式输出' };
  }
  if (
    requirements.maxCostPer1kTokensUsd !== undefined &&
    entry.costPer1kTokensUsd > requirements.maxCostPer1kTokensUsd
  ) {
    return {
      ok: false,
      mismatchReason: `费率 ${entry.costPer1kTokensUsd} 超出上限 ${requirements.maxCostPer1kTokensUsd}`,
    };
  }
  return { ok: true };
}

export function selectCompatibleFallback(
  matrix: ModelCapabilityEntry[],
  primaryId: string,
  requirements: ModelCompatibilityRequirements = {},
): ModelSelectionResult {
  const primary = matrix.find((item) => item.id === primaryId);
  let primaryReason = '主模型未注册';
  if (primary) {
    const check = isModelCompatible(primary, requirements);
    if (check.ok) {
      return {
        selected: primary,
        usedFallback: false,
        reason: `主模型 ${primary.id} 满足全部能力要求`,
      };
    }
    primaryReason = check.mismatchReason ?? '主模型不满足要求';
  }

  const order = requirements.preferredOrder ?? [];
  const orderedCandidates = [
    ...order
      .map((id) => matrix.find((item) => item.id === id))
      .filter((item): item is ModelCapabilityEntry => Boolean(item && item.id !== primaryId)),
    ...matrix.filter((item) => item.id !== primaryId && !order.includes(item.id)),
  ];

  for (const candidate of orderedCandidates) {
    const check = isModelCompatible(candidate, requirements);
    if (check.ok) {
      return {
        selected: candidate,
        usedFallback: true,
        reason: `主模型 ${primaryId} 不可降级使用（${primaryReason}），已切换至兼容备选 ${candidate.id}`,
      };
    }
  }

  return {
    selected: null,
    usedFallback: false,
    reason: `主模型 ${primaryId} 不满足要求（${primaryReason}），且无满足约束的兼容备选模型`,
  };
}
