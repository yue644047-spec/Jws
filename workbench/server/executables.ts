import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { delimiter, isAbsolute, join, resolve } from 'node:path';
import { parseEnv } from 'node:util';
import type { StudioConfig } from './config.ts';
import type { ToolAvailability } from './types.ts';
import { normalizeDeepSeekModel } from '../shared/models.ts';

function scanNewestBinary(baseDir: string, relativeExe: string): string | null {
  if (!existsSync(baseDir)) return null;
  try {
    const dirs = readdirSync(baseDir, { withFileTypes: true })
      .filter(entry => entry.isDirectory())
      .map(entry => entry.name)
      .sort()
      .reverse();
    for (const dir of dirs) {
      const candidate = join(baseDir, dir, relativeExe);
      if (existsSync(candidate)) return candidate;
    }
  } catch {
    return null;
  }
  return null;
}

export function resolveOnPath(command: string, env: NodeJS.ProcessEnv = process.env): string | null {
  if (isAbsolute(command)) return existsSync(command) ? command : null;
  const pathValue = env.PATH ?? env.Path ?? '';
  const dirs = pathValue.split(delimiter).filter(Boolean);
  const exts = process.platform === 'win32'
    ? (env.PATHEXT ?? '.EXE;.CMD;.BAT').split(';').filter(Boolean)
    : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = join(dir, command.toLowerCase().endsWith(ext.toLowerCase()) ? command : command + ext);
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

export function resolveCodexExecutable(env: NodeJS.ProcessEnv = process.env): string | null {
  const onPath = resolveOnPath('codex', env);
  if (onPath) return onPath;
  if (process.platform === 'win32') {
    const localAppData = env.LOCALAPPDATA;
    if (localAppData) {
      const hit = scanNewestBinary(join(localAppData, 'OpenAI', 'Codex', 'bin'), 'codex.exe');
      if (hit) return hit;
    }
    const appData = env.APPDATA;
    if (appData) {
      for (const name of ['codex.cmd', 'codex.exe']) {
        const candidate = join(appData, 'npm', name);
        if (existsSync(candidate)) return candidate;
      }
    }
  }
  return null;
}

function isElectronDesktopBinary(exePath: string): boolean {
  const dir = resolve(exePath, '..');
  return existsSync(join(dir, 'resources.pak')) || existsSync(join(dir, 'chrome_100_percent.pak'));
}

export function resolveAntigravityExecutable(jwsRoot: string, env: NodeJS.ProcessEnv = process.env): string | null {
  for (const cmd of ['agy', 'antigravity']) {
    const onPath = resolveOnPath(cmd, env);
    if (onPath && !isElectronDesktopBinary(onPath)) return onPath;
  }
  const bundled = scanNewestBinary(join(jwsRoot, 'artifacts', 'antigravity-cli'), 'antigravity.exe');
  if (bundled && !isElectronDesktopBinary(bundled)) return bundled;
  if (process.platform === 'win32') {
    const localAppData = env.LOCALAPPDATA;
    if (localAppData) {
      for (const rel of [
        join(localAppData, 'agy', 'bin', 'agy.exe'),
        join(localAppData, 'Programs', 'antigravity', 'bin', 'antigravity.cmd'),
      ]) {
        if (existsSync(rel) && !isElectronDesktopBinary(rel)) return rel;
      }
    }
  }
  return null;
}

export function resolveTraeExecutable(env: NodeJS.ProcessEnv = process.env): string | null {
  for (const cmd of ['trae-cli', 'trae-cli.exe']) {
    const onPath = resolveOnPath(cmd, env);
    if (onPath) return onPath;
  }
  const home = env.USERPROFILE ?? env.HOME;
  if (home) {
    for (const rel of [
      join(home, '.local', 'bin', 'trae-cli.exe'),
      join(home, '.local', 'bin', 'trae-cli'),
    ]) {
      if (existsSync(rel)) return rel;
    }
  }
  if (process.platform === 'win32' && env.APPDATA) {
    for (const rel of [
      join(env.APPDATA, 'uv', 'tools', 'trae-agent', 'Scripts', 'trae-cli.exe'),
      join(env.APPDATA, 'uv', 'tools', 'trae-agent', 'bin', 'trae-cli'),
    ]) {
      if (existsSync(rel)) return rel;
    }
  }
  return null;
}

function readEnvFileKey(filePath: string, keyName: string): string | null {
  if (!existsSync(filePath)) return null;
  try {
    const bytes = readFileSync(filePath);
    let text = bytes[0] === 0xff && bytes[1] === 0xfe ? bytes.toString('utf16le') : bytes.toString('utf8');
    if (text.includes('\uFFFD')) text = new TextDecoder('gb18030').decode(bytes);
    const parsed = parseEnv(text);
    const raw = parsed[keyName]?.trim();
    if (raw) return raw;
    const keys = text.match(/\bsk-[A-Za-z0-9_-]{12,}\b/gu);
    return keys?.[0] ?? null;
  } catch {
    return null;
  }
}

export interface DeepSeekCredentials {
  apiKey: string;
  baseUrl: string;
  model: string;
  sourcePath: string;
}

export function resolveDeepSeekCredentials(
  config: StudioConfig,
  env: NodeJS.ProcessEnv = process.env,
): DeepSeekCredentials | null {
  const modelJsonPath = join(config.jwsRoot, 'hub', 'model-api.json');
  let baseUrl = config.defaultBaseUrl;
  let model = config.defaultModel;
  let credentialFile: string | null = null;
  let credentialField = 'DEEPSEEK_API_KEY';

  if (existsSync(modelJsonPath)) {
    try {
      const raw = JSON.parse(readFileSync(modelJsonPath, 'utf8')) as {
        baseUrl?: unknown;
        model?: unknown;
        credentialFile?: unknown;
        credentialField?: unknown;
      };
      if (typeof raw.baseUrl === 'string' && raw.baseUrl.trim()) baseUrl = raw.baseUrl.trim().replace(/\/+$/u, '');
      if (typeof raw.model === 'string' && raw.model.trim()) model = normalizeDeepSeekModel(raw.model, model);
      if (typeof raw.credentialFile === 'string' && raw.credentialFile.trim()) {
        credentialFile = resolve(config.jwsRoot, raw.credentialFile.trim());
      }
      if (typeof raw.credentialField === 'string' && raw.credentialField.trim()) {
        credentialField = raw.credentialField.trim();
      }
    } catch { /* ignore invalid model-api.json */ }
  }

  if (typeof env.DEEPSEEK_BASE_URL === 'string' && env.DEEPSEEK_BASE_URL.trim()) {
    baseUrl = env.DEEPSEEK_BASE_URL.trim().replace(/\/+$/u, '');
  }

  if (typeof env.DEEPSEEK_API_KEY === 'string' && env.DEEPSEEK_API_KEY.trim()) {
    return { apiKey: env.DEEPSEEK_API_KEY.trim(), baseUrl, model, sourcePath: 'env:DEEPSEEK_API_KEY' };
  }

  const candidates = [
    ...(credentialFile ? [credentialFile] : []),
    join(config.jwsRoot, 'hub', 'model-api.env'),
    join(config.jwsRoot, 'hub', '.env'),
    join(config.jwsRoot, '.env'),
  ];
  for (const file of candidates) {
    const key = readEnvFileKey(file, credentialField);
    if (key) return { apiKey: key, baseUrl, model, sourcePath: file };
  }
  return null;
}

export function hasDeepSeekCredential(config: StudioConfig, env: NodeJS.ProcessEnv = process.env): boolean {
  return resolveDeepSeekCredentials(config, env) !== null;
}

export function inspectToolAvailability(config: StudioConfig, env: NodeJS.ProcessEnv = process.env): ToolAvailability[] {
  const codexPath = resolveCodexExecutable(env);
  const agyPath = resolveAntigravityExecutable(config.jwsRoot, env);
  const traePath = resolveTraeExecutable(env);
  const dsCred = resolveDeepSeekCredentials(config, env);

  return [
    {
      id: 'codex',
      name: 'Codex CLI',
      available: codexPath !== null,
      path: codexPath,
      reason: codexPath ? null : '未在本机找到 codex 可执行文件',
    },
    {
      id: 'deepseek',
      name: 'DeepSeek API（Jws 内置）',
      available: dsCred !== null,
      path: dsCred ? `${dsCred.baseUrl} (${dsCred.sourcePath})` : null,
      reason: dsCred ? null : '未配置 DEEPSEEK_API_KEY（可置于 Jws/hub/model-api.env 或环境变量）',
    },
    {
      id: 'antigravity',
      name: 'Antigravity CLI',
      available: agyPath !== null,
      path: agyPath,
      reason: agyPath ? null : '未在本机找到 antigravity / agy 可执行文件',
    },
    {
      id: 'trae',
      name: 'Trae Agent CLI',
      available: traePath !== null,
      path: traePath,
      reason: traePath
        ? null
        : '未在本机找到 trae-cli（安装：uv tool install --with docker --with pexpect --with "pydantic<2.12" git+https://github.com/bytedance/trae-agent）',
    },
  ];
}
