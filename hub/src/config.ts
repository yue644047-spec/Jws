import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { atomicWrite } from './atomic.ts';
import { readModelApiConfig, readModelApiError } from './model-api.ts';
import type { ModelApiConfig } from './model-api.ts';

/** 外部感知的最小配置：只读公开行情，不带账号密钥。 */
export type ExternalRuleType = 'price-above' | 'price-below' | 'change24h';
export type ExternalRule = { symbol: string; type: ExternalRuleType; value: number };
export type ExternalConfig = {
  enabled: boolean;
  intervalMs: number;
  cooldownMs: number;
  symbols: string[];
  rules: ExternalRule[];
  notify: boolean;
};

export type Config = {
  port: number; host: string; token: string; dataDir: string;
  ollamaUrl: string; textModel: string; visionModel: string;
  quietHours: number[]; enableAi: boolean; copyVerificationCodes: boolean;
  timeZone: string; dailyReminderLimit: number; defaultReminderHour: number;
  desktopReminders: boolean; dashboardPort: number; demo: boolean;
  external: ExternalConfig;
  modelApi?: ModelApiConfig;
  modelApiError?: string;
};
const HUB_DIR = join(import.meta.dirname, '..');
const CONFIG_PATH = join(HUB_DIR, 'config.json');
const SYMBOL = /^[A-Z0-9]{2,10}-[A-Z0-9]{2,10}$/;
const RULE_TYPES: ExternalRuleType[] = ['price-above', 'price-below', 'change24h'];

export function defaults(): Config {
  return {
    port: 7788, host: '0.0.0.0', token: randomBytes(24).toString('hex'),
    dataDir: join(HUB_DIR, 'data'), ollamaUrl: 'http://127.0.0.1:11434',
    textModel: 'qwen3:4b', visionModel: 'qwen3-vl:8b', quietHours: [23, 8], enableAi: true,
    copyVerificationCodes: process.platform === 'win32', timeZone: 'Asia/Shanghai', dailyReminderLimit: 5,
    defaultReminderHour: 18, desktopReminders: process.platform === 'win32', dashboardPort: 7787, demo: false,
    external: {
      enabled: true,
      intervalMs: 60_000,
      cooldownMs: 10 * 60_000,
      symbols: ['BTC-USDT', 'ETH-USDT', 'ZEC-USDT'],
      rules: [
        { symbol: 'BTC-USDT', type: 'change24h', value: 5 },
        { symbol: 'ETH-USDT', type: 'change24h', value: 5 },
        { symbol: 'ZEC-USDT', type: 'change24h', value: 5 }
      ],
      notify: true
    }
  };
}

export function validateExternal(value: unknown): ExternalConfig {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('external 必须是对象');
  const row = value as Record<string, unknown>;
  if (typeof row.enabled !== 'boolean') throw new Error('external.enabled 必须为布尔值');
  if (!Number.isInteger(row.intervalMs) || (row.intervalMs as number) < 15_000 || (row.intervalMs as number) > 3_600_000) {
    throw new Error('external.intervalMs 需为 15000–3600000 毫秒');
  }
  if (!Number.isInteger(row.cooldownMs) || (row.cooldownMs as number) < 60_000 || (row.cooldownMs as number) > 86_400_000) {
    throw new Error('external.cooldownMs 需为 60000–86400000 毫秒');
  }
  if (!Array.isArray(row.symbols) || row.symbols.length < 1 || row.symbols.length > 12) {
    throw new Error('external.symbols 需要 1–12 个交易对');
  }
  const symbols = row.symbols.map(symbol => {
    if (typeof symbol !== 'string' || !SYMBOL.test(symbol)) throw new Error('external.symbols 含无效交易对：' + String(symbol));
    return symbol;
  });
  if (new Set(symbols).size !== symbols.length) throw new Error('external.symbols 有重复交易对');
  if (!Array.isArray(row.rules) || row.rules.length > 24) throw new Error('external.rules 需为数组，最多 24 条');
  const rules = row.rules.map(rule => {
    if (!rule || typeof rule !== 'object' || Array.isArray(rule)) throw new Error('external.rules 含无效规则');
    const item = rule as Record<string, unknown>;
    if (typeof item.symbol !== 'string' || !symbols.includes(item.symbol)) {
      throw new Error('external.rules 的 symbol 必须出现在 external.symbols 中：' + String(item.symbol));
    }
    if (typeof item.type !== 'string' || !RULE_TYPES.includes(item.type as ExternalRuleType)) {
      throw new Error('external.rules.type 只能是 price-above、price-below 或 change24h');
    }
    if (typeof item.value !== 'number' || !Number.isFinite(item.value) || item.value <= 0) {
      throw new Error('external.rules.value 必须是正数');
    }
    return { symbol: item.symbol, type: item.type as ExternalRuleType, value: item.value };
  });
  if (typeof row.notify !== 'boolean') throw new Error('external.notify 必须为布尔值');
  return {
    enabled: row.enabled,
    intervalMs: row.intervalMs as number,
    cooldownMs: row.cooldownMs as number,
    symbols,
    rules,
    notify: row.notify
  };
}

export function loadConfig(configPath = CONFIG_PATH): Config {
  configPath = resolve(configPath);
  let cfg: Config;
  if (existsSync(configPath)) {
    const parsed = JSON.parse(readFileSync(configPath, 'utf8')) as Partial<Config>;
    cfg = {
      ...defaults(),
      ...parsed,
      // external 是嵌套对象，单独合并缺省字段，避免只改一项时丢掉其他默认。
      external: { ...defaults().external, ...(parsed.external ?? {}) }
    };
  } else {
    cfg = defaults();
    mkdirSync(dirname(configPath), { recursive: true });
    atomicWrite(configPath, JSON.stringify(cfg, null, 2) + '\n');
  }
  if (!Number.isInteger(cfg.port) || cfg.port < 0 || cfg.port > 65535) throw new Error('无效的端口');
  if (typeof cfg.token !== 'string' || cfg.token.length < 16) throw new Error('token 至少需要 16 个字符');
  if (typeof cfg.host !== 'string' || !cfg.host) throw new Error('host 不能为空');
  if (typeof cfg.dataDir !== 'string' || !cfg.dataDir) throw new Error('dataDir 不能为空');
  if (typeof cfg.copyVerificationCodes !== 'boolean') throw new Error('copyVerificationCodes 必须为布尔值');
  try { new Intl.DateTimeFormat('zh-CN', { timeZone: cfg.timeZone }).format(); } catch { throw new Error('timeZone 必须为有效时区'); }
  if (!Number.isInteger(cfg.dailyReminderLimit) || cfg.dailyReminderLimit < 0 || cfg.dailyReminderLimit > 5) throw new Error('dailyReminderLimit 需为 0–5');
  if (!Number.isInteger(cfg.defaultReminderHour) || cfg.defaultReminderHour < 0 || cfg.defaultReminderHour > 23) throw new Error('defaultReminderHour 需为 0–23');
  if (!Number.isInteger(cfg.dashboardPort) || cfg.dashboardPort < 0 || cfg.dashboardPort > 65535 || cfg.dashboardPort === cfg.port) throw new Error('dashboardPort 需为独立有效端口，0 表示关闭');
  if (!Array.isArray(cfg.quietHours) || cfg.quietHours.length !== 2 || cfg.quietHours.some(hour => !Number.isInteger(hour) || hour < 0 || hour > 23)) throw new Error('quietHours 需包含两个 0–23 的整数');
  if (typeof cfg.desktopReminders !== 'boolean') throw new Error('desktopReminders 必须为布尔值');
  cfg.external = validateExternal(cfg.external);
  cfg.modelApi = readModelApiConfig();
  cfg.modelApiError = cfg.modelApi ? undefined : readModelApiError();
  cfg.dataDir = resolve(dirname(configPath), cfg.dataDir);
  for (const d of ['items', 'raw', 'state']) mkdirSync(join(cfg.dataDir, d), { recursive: true });
  return cfg;
}
