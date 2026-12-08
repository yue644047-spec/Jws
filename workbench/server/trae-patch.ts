import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * trae-agent 的 bash 工具在中文 Windows 下必崩的补丁。
 *
 * 根因：`bash_tool.py` 用 `self._process.stdout._buffer.decode()` 读取子进程输出，
 * `.decode()` 默认严格 UTF-8；而 Windows 上它启动的是 `cmd.exe /v:on`，中文系统
 * 下命令输出是 GBK（cp936）字节，遇到中文立刻抛
 * `'utf-8' codec can't decode byte 0xb0 in position ...`，整个工具调用失败。
 *
 * 这不是配置能绕开的：`PYTHONUTF8` 只影响 Python 自己的标准流，不影响 `.decode()`
 * 的默认编码。所以要么放弃 shell（那样 agent 无法跑测试），要么改这一处解码。
 *
 * 补丁只做一件事：UTF-8 解不开时退回 GBK（`errors="replace"`，绝不抛错）。
 * 打过的文件带 marker，重复执行无副作用；`uv tool upgrade` 覆盖后重新执行即可。
 */
export const TRAE_PATCH_MARKER = '# JWS-PATCH: console-decode-tolerant';

const HELPER = [
  '',
  TRAE_PATCH_MARKER,
  'def _jws_decode_console(data: bytes) -> str:',
  '    """中文 Windows 下 cmd.exe 输出 GBK 字节，原实现严格 UTF-8 解码会抛错。"""',
  '    if not data:',
  '        return ""',
  '    try:',
  '        return data.decode("utf-8")',
  '    except UnicodeDecodeError:',
  '        return data.decode("gbk", errors="replace")',
  '',
].join('\n');

const STDOUT_TARGET = 'self._process.stdout._buffer.decode()';
const STDERR_TARGET = 'self._process.stderr._buffer.decode()';

export interface PatchResult {
  source: string;
  changed: boolean;
}

/** 纯函数：把 bash_tool.py 源码改成容忍 GBK 输出的版本。已打过则原样返回。 */
export function patchBashToolSource(source: string): PatchResult {
  if (source.includes(TRAE_PATCH_MARKER)) return { source, changed: false };
  if (!source.includes(STDOUT_TARGET) || !source.includes(STDERR_TARGET)) {
    throw new Error('bash_tool.py 结构与预期不符（找不到 _buffer.decode 调用），未做修改');
  }
  let next = source
    .replace(STDOUT_TARGET, '_jws_decode_console(self._process.stdout._buffer)')
    .replace(STDERR_TARGET, '_jws_decode_console(self._process.stderr._buffer)');
  // Python 在调用时才解析全局名，helper 追加到文件末尾即可被方法体引用。
  if (!next.endsWith('\n')) next += '\n';
  next += HELPER;
  return { source: next, changed: true };
}

/** 候选路径：uv tool 在各平台的安装位置。 */
export function traeBashToolCandidates(env: NodeJS.ProcessEnv = process.env, home = homedir()): string[] {
  const rel = ['trae_agent', 'tools', 'bash_tool.py'];
  const roots: string[] = [];
  if (env.APPDATA) roots.push(join(env.APPDATA, 'uv', 'tools', 'trae-agent', 'Lib', 'site-packages'));
  if (env.LOCALAPPDATA) roots.push(join(env.LOCALAPPDATA, 'uv', 'tools', 'trae-agent', 'Lib', 'site-packages'));
  roots.push(
    join(home, '.local', 'share', 'uv', 'tools', 'trae-agent', 'lib', 'python3.12', 'site-packages'),
    join(home, '.local', 'share', 'uv', 'tools', 'trae-agent', 'lib', 'python3.11', 'site-packages'),
    join(home, '.local', 'share', 'uv', 'tools', 'trae-agent', 'lib', 'python3.13', 'site-packages'),
  );
  return roots.map(root => join(root, ...rel));
}

export type PatchStatus = 'already' | 'applied' | 'not-found' | 'skipped';

export interface EnsurePatchResult {
  status: PatchStatus;
  path: string | null;
  message: string;
}

/**
 * 确保本机 trae-agent 的 bash 工具已打补丁。
 *
 * 只在 win32 生效：Linux/macOS 下 cmd.exe 分支根本不会执行，不必改动用户环境。
 * `apply=false` 时只检查状态，供 runner 决策与日志使用。
 */
export function ensureTraeAgentBashPatch(options: {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  candidates?: string[];
  apply?: boolean;
} = {}): EnsurePatchResult {
  const platform = options.platform ?? process.platform;
  if (platform !== 'win32') {
    return { status: 'skipped', path: null, message: '非 Windows 平台，无需打补丁' };
  }
  const candidates = options.candidates ?? traeBashToolCandidates(options.env);
  const file = candidates.find(candidate => existsSync(candidate));
  if (!file) {
    return { status: 'not-found', path: null, message: '未找到 trae-agent 的 bash_tool.py，无法打补丁' };
  }
  let current: string;
  try {
    current = readFileSync(file, 'utf8');
  } catch (err) {
    return { status: 'not-found', path: file, message: `读取 bash_tool.py 失败：${err instanceof Error ? err.message : String(err)}` };
  }
  if (current.includes(TRAE_PATCH_MARKER)) {
    return { status: 'already', path: file, message: 'bash 工具已是可容忍 GBK 输出的版本' };
  }
  if (!options.apply) {
    return { status: 'applied', path: file, message: 'bash 工具尚未打补丁（仅检查，未修改）' };
  }
  const patched = patchBashToolSource(current);
  writeFileSync(file, patched.source, 'utf8');
  return { status: 'applied', path: file, message: '已为 trae-agent 的 bash 工具打上 GBK 容忍补丁' };
}
