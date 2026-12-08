// Official API IDs, checked against https://api-docs.deepseek.com/api/list-models/.
export const DEEPSEEK_MODELS = ['deepseek-flash', 'deepseek-v4-pro'] as const;
export type DeepSeekModelId = (typeof DEEPSEEK_MODELS)[number];
export const DEFAULT_DEEPSEEK_MODEL: DeepSeekModelId = 'deepseek-flash';
export const DEEPSEEK_MODEL_LABELS: Record<DeepSeekModelId, string> = {
  'deepseek-flash': 'DeepSeek Flash',
  'deepseek-v4-pro': 'DeepSeek Pro',
};

const LEGACY_MODEL_ALIASES: Record<string, DeepSeekModelId> = {
  'deepseek-v4-flash': 'deepseek-flash',
  'deepseek-v4-flash-vision-exp': 'deepseek-flash',
  // Migrate retired selections to the default; choosing Pro stays explicit.
  'deepseek-chat': 'deepseek-flash',
  'deepseek-reasoner': 'deepseek-flash',
};

export function isDeepSeekModel(value: unknown): value is DeepSeekModelId {
  return typeof value === 'string' && (DEEPSEEK_MODELS as readonly string[]).includes(value);
}

export function resolveDeepSeekModel(value: unknown): DeepSeekModelId | undefined {
  if (typeof value !== 'string') return undefined;
  const model = value.trim();
  return isDeepSeekModel(model) ? model : Object.hasOwn(LEGACY_MODEL_ALIASES, model) ? LEGACY_MODEL_ALIASES[model] : undefined;
}

export function normalizeDeepSeekModel(value: unknown, fallback: unknown = DEFAULT_DEEPSEEK_MODEL): DeepSeekModelId {
  return resolveDeepSeekModel(value) ?? resolveDeepSeekModel(fallback) ?? DEFAULT_DEEPSEEK_MODEL;
}
