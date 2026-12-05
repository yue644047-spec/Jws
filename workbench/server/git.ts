import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { DiffFile, DiffLine, GitBaseline, WorkspaceDiff } from './types.ts';

const MAX_DIFF_LINES_PER_FILE = 400;
const MAX_UNTRACKED_BYTES = 128 * 1024;
/** 单次返回的文件条目上限；超出时通过 totalFiles/truncated 明确告知，并支持分页与逐文件读取。 */
const MAX_TOTAL_FILES = 60;

export function execGit(cwd: string, args: readonly string[], signal?: AbortSignal): Promise<string> {
  return new Promise((resolveOut, rejectOut) => {
    execFile('git', args, { cwd, signal, windowsHide: true, maxBuffer: 12 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) {
        const msg = (stderr || stdout || error.message).trim();
        rejectOut(new Error(msg || `git ${args[0] ?? ''} 失败`));
        return;
      }
      resolveOut(stdout);
    });
  });
}

function parseUnifiedDiff(raw: string): DiffFile[] {
  const files: DiffFile[] = [];
  const lines = raw.split(/\r?\n/u);
  let current: DiffFile | null = null;
  let oldNum = 0;
  let newNum = 0;

  const pushCurrent = () => {
    if (current) files.push(current);
    current = null;
  };

  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      pushCurrent();
      const match = /^diff --git a\/(.+?) b\/(.+)$/u.exec(line);
      const path = match ? match[2] : line.slice('diff --git '.length);
      current = {
        path,
        status: 'modified',
        additions: 0,
        deletions: 0,
        lines: [],
      };
      continue;
    }
    if (!current) continue;
    if (line.startsWith('new file mode')) {
      current.status = 'added';
      continue;
    }
    if (line.startsWith('deleted file mode')) {
      current.status = 'deleted';
      continue;
    }
    if (line.startsWith('rename from ')) {
      current.status = 'renamed';
      continue;
    }
    if (line.startsWith('index ') || line.startsWith('--- ') || line.startsWith('+++ ') || line.startsWith('similarity ') || line.startsWith('rename to ')) {
      continue;
    }
    if (line.startsWith('@@')) {
      const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/u.exec(line);
      oldNum = m ? Number(m[1]) : 1;
      newNum = m ? Number(m[2]) : 1;
      if (current.lines.length < MAX_DIFF_LINES_PER_FILE) {
        current.lines.push({ kind: 'hunk', oldLine: null, newLine: null, text: line });
      } else {
        current.truncated = true;
      }
      continue;
    }
    if (line.startsWith('Binary files ')) {
      current.binary = true;
      current.lines.push({ kind: 'hunk', oldLine: null, newLine: null, text: 'Binary file changed' });
      continue;
    }
    if (line.startsWith('+')) {
      current.additions++;
      if (current.lines.length < MAX_DIFF_LINES_PER_FILE) {
        current.lines.push({ kind: 'add', oldLine: null, newLine: newNum++, text: line.slice(1) });
      } else {
        newNum++;
        current.truncated = true;
      }
      continue;
    }
    if (line.startsWith('-')) {
      current.deletions++;
      if (current.lines.length < MAX_DIFF_LINES_PER_FILE) {
        current.lines.push({ kind: 'del', oldLine: oldNum++, newLine: null, text: line.slice(1) });
      } else {
        oldNum++;
        current.truncated = true;
      }
      continue;
    }
    if (line.startsWith(' ')) {
      if (current.lines.length < MAX_DIFF_LINES_PER_FILE) {
        current.lines.push({ kind: 'ctx', oldLine: oldNum++, newLine: newNum++, text: line.slice(1) });
      } else {
        oldNum++;
        newNum++;
        current.truncated = true;
      }
    }
  }
  pushCurrent();
  return files;
}

function buildUntrackedDiff(cwd: string, relPath: string): DiffFile | null {
  const full = join(cwd, relPath);
  if (!existsSync(full)) return null;
  try {
    const stat = statSync(full);
    if (!stat.isFile() || stat.size > MAX_UNTRACKED_BYTES) {
      return {
        path: relPath,
        status: 'untracked',
        additions: 0,
        deletions: 0,
        truncated: true,
        lines: [{ kind: 'hunk', oldLine: null, newLine: null, text: `新文件 (${stat.size} bytes)，超出逐行展示上限` }],
      };
    }
    const buf = readFileSync(full);
    if (buf.includes(0)) {
      return {
        path: relPath,
        status: 'untracked',
        additions: 0,
        deletions: 0,
        binary: true,
        lines: [{ kind: 'hunk', oldLine: null, newLine: null, text: '新增二进制文件' }],
      };
    }
    const rawLines = buf.toString('utf8').split(/\r?\n/u);
    if (rawLines.length > 1 && rawLines.at(-1) === '') rawLines.pop();
    const truncated = rawLines.length > MAX_DIFF_LINES_PER_FILE;
    const shown = rawLines.slice(0, MAX_DIFF_LINES_PER_FILE);
    const lines: DiffLine[] = shown.map((text, idx) => ({
      kind: 'add',
      oldLine: null,
      newLine: idx + 1,
      text,
    }));
    return {
      path: relPath,
      status: 'untracked',
      additions: rawLines.length,
      deletions: 0,
      truncated,
      lines,
    };
  } catch {
    return null;
  }
}

export interface DiffQuery {
  /** 分页偏移（按文件条目计）。 */
  offset?: number;
  /** 本页最多返回的文件数，默认 MAX_TOTAL_FILES。 */
  limit?: number;
  /** 只返回指定路径的条目（逐文件读取）。 */
  path?: string;
  /** 任务基线；提供时用于标注每个文件的改动归属。 */
  baseline?: GitBaseline | null;
  /**
   * 归属标注模式：
   * - `baseline`（默认）：有基线时区分任务前/本轮，无基线时标注 unknown。
   * - `none`：不标注归属（用于内部统计等不需要归属的场景）。
   * - `snapshot`：无基线时按「当前工作区快照」标注，即所有改动都视为任务前已有。
   *   用于 SSE 广播等无法携带线程基线的场景，避免前端把历史脏改动误判为本轮交付。
   */
  ownership?: 'baseline' | 'none' | 'snapshot';
}

/** 改动归属：任务前已有 / 本轮可归属 / 历史任务无法确认。 */
export type DiffOwnership = 'preexisting' | 'task' | 'unknown';

/** 计算文件内容指纹；文件不存在（已删除）时返回固定标记。 */
export function hashFile(cwd: string, relPath: string): string {
  const full = join(cwd, relPath);
  try {
    if (!existsSync(full)) return 'deleted';
    const stat = statSync(full);
    if (!stat.isFile()) return 'not-a-file';
    return createHash('sha256').update(readFileSync(full)).digest('hex');
  } catch {
    return 'unreadable';
  }
}

/** 批量计算路径指纹，用于记录“审阅时的内容”，阻止验收后二次修改仍被提交。 */
export function hashPaths(cwd: string, paths: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const p of paths) {
    const key = p.replace(/\\/gu, '/');
    out[key] = hashFile(cwd, key);
  }
  return out;
}

/** 列出工作区全部变更路径（已跟踪 + 未跟踪），不受分页上限影响。 */
export async function listChangedPaths(cwd: string, signal?: AbortSignal): Promise<string[]> {
  const resolvedCwd = resolve(cwd);
  if (!existsSync(join(resolvedCwd, '.git'))) return [];
  const snapshot = await readSnapshot(resolvedCwd, signal);
  const all = [
    ...snapshot.tracked.map(f => f.path),
    ...snapshot.untrackedPaths,
  ].map(p => p.replace(/\\/gu, '/'));
  return [...new Set(all)].sort();
}

interface WorkspaceSnapshot {
  head: string | null;
  branch: string | null;
  upstream: string | null;
  tracked: DiffFile[];
  untrackedPaths: string[];
}

async function readSnapshot(cwd: string, signal?: AbortSignal): Promise<WorkspaceSnapshot> {
  const head = (await execGit(cwd, ['rev-parse', 'HEAD'], signal).catch(() => '')).trim() || null;
  const branch = (await execGit(cwd, ['branch', '--show-current'], signal).catch(() => '')).trim() || null;
  const upstream = (await execGit(cwd, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], signal).catch(() => '')).trim() || null;

  const diffRaw = head
    ? await execGit(cwd, ['diff', '--no-color', '--unified=3', 'HEAD'], signal).catch(() => '')
    : await execGit(cwd, ['diff', '--no-color', '--unified=3'], signal).catch(() => '');
  const tracked = parseUnifiedDiff(diffRaw);

  const untrackedOut = await execGit(cwd, ['ls-files', '--others', '--exclude-standard'], signal).catch(() => '');
  const untrackedPaths = untrackedOut.split(/\r?\n/u).map(v => v.trim()).filter(Boolean);

  return { head, branch, upstream, tracked, untrackedPaths };
}

export async function collectWorkspaceDiff(cwd: string, signal?: AbortSignal, query: DiffQuery = {}): Promise<WorkspaceDiff> {
  const resolvedCwd = resolve(cwd);
  const now = Date.now();
  if (!existsSync(join(resolvedCwd, '.git'))) {
    return {
      cwd: resolvedCwd,
      isGitRepo: false,
      branch: null,
      upstream: null,
      head: null,
      files: [],
      totalAdditions: 0,
      totalDeletions: 0,
      capturedAt: now,
      totalFiles: 0,
      offset: 0,
      limit: 0,
      truncated: false,
    };
  }

  const snapshot = await readSnapshot(resolvedCwd, signal);

  // 完整清单：已跟踪变更 + 全部未跟踪文件，不做静默截断。
  const allPaths: { path: string; tracked: DiffFile | null }[] = [
    ...snapshot.tracked.map(f => ({ path: f.path, tracked: f })),
    ...snapshot.untrackedPaths.map(p => ({ path: p, tracked: null })),
  ];

  // 展示上限只约束默认分页大小，调用方显式请求更大页时必须能取到完整清单。
  const limit = Math.max(1, Math.floor(query.limit ?? MAX_TOTAL_FILES));
  const offset = Math.max(0, Math.floor(query.offset ?? 0));

  let selected = allPaths;
  if (query.path) {
    const wanted = query.path.replace(/\\/gu, '/');
    selected = allPaths.filter(entry => entry.path.replace(/\\/gu, '/') === wanted);
  }
  const page = selected.slice(offset, offset + limit);

  const files: DiffFile[] = [];
  for (const entry of page) {
    if (entry.tracked) {
      files.push(entry.tracked);
      continue;
    }
    const built = buildUntrackedDiff(resolvedCwd, entry.path);
    if (built) files.push(built);
  }

  // 归属标注：任务开始前就已脏的文件不属于本轮改动；缺少基线时无法确认。
  const ownershipMode = query.ownership ?? 'baseline';
  if (ownershipMode !== 'none') {
    const hasBaseline = Boolean(query.baseline);
    const preexisting = new Set((query.baseline?.dirtyPaths ?? []).map(p => p.replace(/\\/gu, '/')));
    for (const file of files) {
      const key = file.path.replace(/\\/gu, '/');
      if (hasBaseline) {
        file.ownership = preexisting.has(key) ? 'preexisting' : 'task';
      } else {
        // 无基线：snapshot 模式下当前所有改动都早于任何任务，保守标为任务前已有。
        file.ownership = ownershipMode === 'snapshot' ? 'preexisting' : 'unknown';
      }
    }
  }

  let totalAdditions = 0;
  let totalDeletions = 0;
  for (const file of files) {
    totalAdditions += file.additions;
    totalDeletions += file.deletions;
  }

  return {
    cwd: resolvedCwd,
    isGitRepo: true,
    branch: snapshot.branch,
    upstream: snapshot.upstream,
    head: snapshot.head,
    files,
    totalAdditions,
    totalDeletions,
    capturedAt: now,
    totalFiles: selected.length,
    offset,
    limit,
    truncated: offset + files.length < selected.length,
  };
}

/** 记录任务开始时的 Git 基线，用于区分“任务前已有改动”和“本轮可归属改动”。 */
export async function captureGitBaseline(cwd: string, signal?: AbortSignal): Promise<GitBaseline | null> {
  const resolvedCwd = resolve(cwd);
  if (!existsSync(join(resolvedCwd, '.git'))) return null;
  const head = (await execGit(resolvedCwd, ['rev-parse', 'HEAD'], signal).catch(() => '')).trim() || null;
  const staged = (await execGit(resolvedCwd, ['diff', '--cached', '--name-only'], signal).catch(() => ''))
    .split(/\r?\n/u).map(v => v.trim()).filter(Boolean);
  const snapshot = await readSnapshot(resolvedCwd, signal);
  const dirtyPaths = [
    ...snapshot.tracked.map(f => f.path),
    ...snapshot.untrackedPaths,
  ].map(p => p.replace(/\\/gu, '/'));
  return {
    head,
    stagedPaths: staged.map(p => p.replace(/\\/gu, '/')),
    dirtyPaths: [...new Set(dirtyPaths)].sort(),
    capturedAt: Date.now(),
  };
}

export interface CommitOptions {
  /** 任务开始时记录的基线；缺失时无法确认改动归属，拒绝提交。 */
  baseline?: GitBaseline | null;
  /** 允许交付的路径白名单（通常是任务期间被审阅过的改动）。 */
  allowPaths?: readonly string[];
  /** 审阅时的内容指纹；提供时校验文件在验收后未被二次修改。 */
  reviewedHashes?: Record<string, string> | null;
}

export interface CommitResult {
  commit: string;
  upstream: string;
  output: string;
  committedPaths: string[];
}

/**
 * 提交并推送任务改动。
 *
 * 与旧实现的关键差异：不再执行 `git add -A`。只提交“任务基线之后新增/变化、
 * 且出现在允许清单中”的路径；若存在无法安全隔离的既有改动（任务开始前就已
 * 修改或已暂存的文件），直接拒绝提交，避免把无关改动一并推送。
 */
export async function commitAndPush(
  cwd: string,
  message: string,
  signal?: AbortSignal,
  options: CommitOptions = {},
): Promise<CommitResult> {
  const resolvedCwd = resolve(cwd);
  if (!existsSync(join(resolvedCwd, '.git'))) {
    throw new Error('当前目录不是 Git 仓库，无法提交推送');
  }
  const upstream = (await execGit(resolvedCwd, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], signal).catch(() => '')).trim();
  if (!upstream) {
    throw new Error('当前分支未配置 Git 上游分支，请先绑定上游后再推送');
  }

  const baseline = options.baseline ?? null;
  if (!baseline) {
    throw new Error('缺少任务开始时的 Git 基线，无法确认改动归属，已停止提交推送');
  }

  const snapshot = await readSnapshot(resolvedCwd, signal);
  const currentHead = snapshot.head;
  if (baseline.head && currentHead && baseline.head !== currentHead) {
    throw new Error(`任务期间 HEAD 已变化（${baseline.head.slice(0, 8)} → ${currentHead.slice(0, 8)}），已停止提交推送`);
  }

  const dirtyNow = new Set([
    ...snapshot.tracked.map(f => f.path),
    ...snapshot.untrackedPaths,
  ].map(p => p.replace(/\\/gu, '/')));

  const preexisting = new Set(baseline.dirtyPaths);
  const stagedBefore = new Set(baseline.stagedPaths);
  const allow = options.allowPaths ? new Set(options.allowPaths.map(p => p.replace(/\\/gu, '/'))) : null;

  // 任务开始前已暂存的文件若仍处于暂存区，说明暂存区内容可能被一并提交，直接拒绝。
  const stagedNow = new Set(
    (await execGit(resolvedCwd, ['diff', '--cached', '--name-only'], signal).catch(() => ''))
      .split(/\r?\n/u).map(v => v.trim()).filter(Boolean).map(p => p.replace(/\\/gu, '/')),
  );
  const stillStaged = [...stagedBefore].filter(p => stagedNow.has(p));
  if (stillStaged.length > 0) {
    throw new Error(`以下文件在任务开始前已暂存且仍在暂存区，无法安全隔离：${stillStaged.slice(0, 5).join(', ')}`);
  }
  // 任务期间新出现的暂存改动同样不可信：可能是并发操作，提交时会被一并带入。
  const newlyStaged = [...stagedNow].filter(p => !stagedBefore.has(p));
  if (newlyStaged.length > 0) {
    throw new Error(`以下文件在任务期间被暂存，无法确认归属，已停止提交推送：${newlyStaged.slice(0, 5).join(', ')}`);
  }

  const candidates = [...dirtyNow].filter(p => !preexisting.has(p));
  const toCommit = allow ? candidates.filter(p => allow.has(p)) : candidates;
  if (toCommit.length === 0) {
    throw new Error('没有可归属到本次任务的改动，已停止提交推送');
  }

  // 内容指纹校验：验收通过后若文件被再次修改，说明交付内容已偏离被审阅的版本，必须停止。
  const reviewedHashes = options.reviewedHashes ?? null;
  // 有白名单却没有审阅指纹：无法证明交付内容与被审阅版本一致，直接拒绝。
  if (allow && !reviewedHashes) {
    throw new Error('缺少审阅时的内容指纹，无法确认交付内容与被审阅版本一致，已停止提交推送');
  }
  if (reviewedHashes) {
    const drifted: string[] = [];
    for (const p of toCommit) {
      const expected = reviewedHashes[p];
      if (!expected) {
        drifted.push(`${p}（缺少审阅指纹）`);
        continue;
      }
      if (hashFile(resolvedCwd, p) !== expected) drifted.push(p);
    }
    if (drifted.length > 0) {
      throw new Error(`以下文件在验收后内容已变化，与审阅版本不一致，已停止提交推送：${drifted.slice(0, 5).join(', ')}`);
    }
  }

  const cleanMsg = message.trim().replace(/[\r\n]+/gu, ' ').slice(0, 120) || 'feat: Jws 流水线验收通过交付';
  // 只暂存白名单内的路径；不使用 `git add -A`，避免把任务外改动带入提交。
  await execGit(resolvedCwd, ['add', '--', ...toCommit], signal);
  // 提交时显式限定路径，确保即使暂存区被并发修改也不会被一并提交。
  await execGit(resolvedCwd, ['commit', '-m', cleanMsg, '--', ...toCommit], signal);

  const commit = (await execGit(resolvedCwd, ['rev-parse', '--short', 'HEAD'], signal)).trim();
  const pushOutput = await execGit(resolvedCwd, ['push'], signal);
  return {
    commit,
    upstream,
    output: pushOutput.trim() || `已推送 ${commit} -> ${upstream}`,
    committedPaths: toCommit,
  };
}
