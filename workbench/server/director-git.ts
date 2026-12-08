import { spawn } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { CheckpointRollbackPreview } from '../shared/director.ts';
import { execGit } from './git.ts';
import { DirectorError } from './director-db.ts';
import { sanitizeLogText } from './tool-gateway.ts';

export interface BaselineStatus {
  headSha: string;
  branch: string;
  dirty: boolean;
  changedFiles: string[];
}

export async function inspectBaseline(cwd: string): Promise<BaselineStatus> {
  if (!existsSync(join(cwd, '.git'))) {
    throw new DirectorError(400, `项目目录尚未初始化 Git 仓库: ${cwd}`);
  }
  const headSha = (await execGit(cwd, ['rev-parse', 'HEAD'])).trim();
  const branch = (await execGit(cwd, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
  const statusOut = await execGit(cwd, ['status', '--porcelain']);
  const changedFiles = statusOut
    .split(/\r?\n/u)
    .map(line => line.trimEnd())
    .filter(Boolean)
    .map(line => line.slice(3).trim());
  return {
    headSha,
    branch,
    dirty: changedFiles.length > 0,
    changedFiles,
  };
}

export async function createIntegrationBranch(cwd: string, runId: string, baseSha: string): Promise<string> {
  const short = runId.replace(/[^A-Za-z0-9_-]/gu, '').slice(-10);
  const branchName = `jws/run-${short}`;
  await execGit(cwd, ['branch', '-f', branchName, baseSha]);
  return branchName;
}

export async function createNodeWorktree(
  cwd: string,
  worktreeBaseDir: string,
  runId: string,
  nodeId: string,
  attemptIndex: number,
  fromBranch: string,
): Promise<{ worktreePath: string; branchName: string }> {
  mkdirSync(worktreeBaseDir, { recursive: true });
  const safeRun = runId.replace(/[^A-Za-z0-9_-]/gu, '').slice(-8);
  const safeNode = nodeId.replace(/[^A-Za-z0-9_-]/gu, '').slice(0, 16);
  const branchName = `jws/wt-${safeRun}-${safeNode}-a${String(attemptIndex)}`;
  const worktreePath = resolve(worktreeBaseDir, `${safeRun}-${safeNode}-a${String(attemptIndex)}`);
  if (existsSync(worktreePath)) {
    return { worktreePath, branchName };
  }
  await execGit(cwd, ['worktree', 'add', '-b', branchName, worktreePath, fromBranch]);
  return { worktreePath, branchName };
}

export async function commitWorktreeChanges(worktreePath: string, message: string): Promise<string | null> {
  const statusOut = await execGit(worktreePath, ['status', '--porcelain']);
  if (!statusOut.trim()) return null;
  await execGit(worktreePath, ['add', '-A']);
  await execGit(worktreePath, ['commit', '-m', message]);
  return (await execGit(worktreePath, ['rev-parse', 'HEAD'])).trim();
}

export async function collectProtectedDiff(worktreePath: string, baseSha: string, paths: readonly string[]): Promise<string> {
  if (paths.length === 0) return '';
  try {
    return await execGit(worktreePath, ['diff', baseSha, '--', ...paths]);
  } catch {
    return '';
  }
}

export interface IntegrationMergeResult {
  ok: boolean;
  integrationWorktreePath: string;
  mergedSha?: string;
  conflicts: string[];
  errorMessage?: string;
}

export async function mergeBranchIntoIntegration(
  cwd: string,
  worktreeBaseDir: string,
  runId: string,
  integrationBranch: string,
  nodeBranch: string,
): Promise<IntegrationMergeResult> {
  mkdirSync(worktreeBaseDir, { recursive: true });
  const safeRun = runId.replace(/[^A-Za-z0-9_-]/gu, '').slice(-8);
  const integrationWorktreePath = resolve(worktreeBaseDir, `${safeRun}-integration`);
  if (!existsSync(integrationWorktreePath)) {
    await execGit(cwd, ['worktree', 'add', integrationWorktreePath, integrationBranch]);
  }

  try {
    await execGit(integrationWorktreePath, ['merge', '--no-ff', '--no-edit', nodeBranch]);
    const mergedSha = (await execGit(integrationWorktreePath, ['rev-parse', 'HEAD'])).trim();
    return { ok: true, integrationWorktreePath, mergedSha, conflicts: [] };
  } catch (error) {
    let conflicts: string[] = [];
    try {
      const conflictOut = await execGit(integrationWorktreePath, ['diff', '--name-only', '--diff-filter=U']);
      conflicts = conflictOut.split(/\r?\n/u).map(s => s.trim()).filter(Boolean);
    } catch {
      // Ignore conflict inspection error.
    }
    try {
      await execGit(integrationWorktreePath, ['merge', '--abort']);
    } catch {
      // Ignore abort failure when merge was rejected before index write.
    }
    return {
      ok: false,
      integrationWorktreePath,
      conflicts,
      errorMessage: error instanceof Error ? error.message : '合并集成分支失败',
    };
  }
}

export async function createPersistentCheckpointRef(cwd: string, checkpointId: string, commitSha: string): Promise<string> {
  const safeId = checkpointId.replace(/[^A-Za-z0-9._-]/gu, '-');
  const refName = `refs/jws/checkpoints/${safeId}`;
  await execGit(cwd, ['update-ref', refName, commitSha]);
  return refName;
}

export interface ManagedProcessResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
}

function killProcessTree(pid: number): void {
  if (process.platform === 'win32') {
    try {
      spawn('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    } catch {
      // Ignore taskkill errors if process already exited.
    }
  } else {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Ignore already exited.
    }
  }
}

export function runManagedCommand(
  cwd: string,
  commandLine: string,
  options: { timeoutMs: number; signal?: AbortSignal },
): Promise<ManagedProcessResult> {
  return new Promise(resolveResult => {
    if (options.signal?.aborted) {
      resolveResult({ exitCode: null, stdout: '', stderr: '任务已被急停中止', timedOut: false, aborted: true });
      return;
    }

    const child = spawn(commandLine, {
      cwd,
      shell: true,
      windowsHide: true,
    });

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let aborted = false;
    let settled = false;

    const finish = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      resolveResult({
        exitCode,
        stdout: sanitizeLogText(stdout.slice(-16_000)),
        stderr: sanitizeLogText(stderr.slice(-16_000)),
        timedOut,
        aborted,
      });
    };

    const onAbort = () => {
      aborted = true;
      if (child.pid) killProcessTree(child.pid);
      finish(null);
    };

    options.signal?.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid) killProcessTree(child.pid);
      finish(null);
    }, Math.max(100, options.timeoutMs));

    child.stdout?.on('data', chunk => {
      stdout += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
    });
    child.stderr?.on('data', chunk => {
      stderr += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
    });
    child.once('error', err => {
      stderr += err.message;
      finish(1);
    });
    child.once('close', code => {
      finish(code);
    });
  });
}

async function resolveGitCommit(cwd: string, gitRef: string): Promise<string> {
  try {
    return (await execGit(cwd, ['rev-parse', '--verify', `${gitRef}^{commit}`])).trim();
  } catch {
    throw new DirectorError(404, `快照引用不存在或已失效: ${gitRef}`);
  }
}

export async function previewCheckpointRollback(
  cwd: string,
  gitRef: string,
): Promise<Omit<CheckpointRollbackPreview, 'checkpointId' | 'runId'>> {
  const baseline = await inspectBaseline(cwd);
  const gitCommit = await resolveGitCommit(cwd, gitRef);
  const diffOut = await execGit(cwd, ['diff', '--name-only', 'HEAD', gitCommit]).catch(() => '');
  const changedFilesFromHead = diffOut
    .split(/\r?\n/u)
    .map(line => line.trim())
    .filter(Boolean);

  return {
    gitRef,
    gitCommit,
    targetPath: cwd,
    isDirty: baseline.dirty,
    dirtyFiles: baseline.changedFiles,
    changedFilesFromHead,
    willCreateSafetyRef: baseline.dirty,
  };
}

export async function executeSafeCheckpointRollback(
  cwd: string,
  gitRef: string,
): Promise<{
  restoredRef: string;
  restoredCommit: string;
  safetyRef: string | null;
  safetyStashCreated: boolean;
}> {
  const baseline = await inspectBaseline(cwd);
  const restoredCommit = await resolveGitCommit(cwd, gitRef);

  let safetyRef: string | null = null;
  let safetyStashCreated = false;

  if (baseline.dirty) {
    const prevStash = await execGit(cwd, ['rev-parse', '--verify', 'stash@{0}']).catch(() => '');
    await execGit(cwd, ['stash', 'push', '--include-untracked', '-m', `jws-safety-before-rollback-${Date.now()}`]);
    const newStash = await execGit(cwd, ['rev-parse', '--verify', 'stash@{0}']).catch(() => '');
    if (newStash.trim() && newStash.trim() !== prevStash.trim()) {
      const candidateRef = `refs/jws/safety/${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
      await execGit(cwd, ['update-ref', candidateRef, newStash.trim()]);
      await execGit(cwd, ['stash', 'drop', 'stash@{0}']).catch(() => '');
      safetyRef = candidateRef;
      safetyStashCreated = true;
    }
  }

  await execGit(cwd, ['reset', '--hard', restoredCommit]);
  await execGit(cwd, ['clean', '-fd']);

  return {
    restoredRef: gitRef,
    restoredCommit,
    safetyRef,
    safetyStashCreated,
  };
}

export async function mergeIntegrationIntoMain(
  cwd: string,
  integrationBranch: string,
): Promise<{ mainBranch: string; mergedCommit: string }> {
  const baseline = await inspectBaseline(cwd);
  if (baseline.dirty) {
    throw new DirectorError(409, '主仓库工作区存在未提交改动，拒绝自动合并，请先提交或清理工作区');
  }

  let mainBranch = baseline.branch;
  const hasMain = await execGit(cwd, ['rev-parse', '--verify', 'refs/heads/main']).then(() => true).catch(() => false);
  const hasMaster = await execGit(cwd, ['rev-parse', '--verify', 'refs/heads/master']).then(() => true).catch(() => false);
  if (hasMain) {
    mainBranch = 'main';
  } else if (hasMaster) {
    mainBranch = 'master';
  }

  if (baseline.branch !== mainBranch) {
    await execGit(cwd, ['checkout', mainBranch]);
  }

  try {
    await execGit(cwd, ['merge', '--no-ff', integrationBranch, '-m', `jws: merge accepted ${integrationBranch}`]);
  } catch (err) {
    await execGit(cwd, ['merge', '--abort']).catch(() => '');
    const msg = err instanceof Error ? err.message : String(err);
    throw new DirectorError(409, `合入主分支 ${mainBranch} 时发生冲突并已回退（--abort）: ${sanitizeLogText(msg)}`);
  }

  const mergedCommit = (await execGit(cwd, ['rev-parse', 'HEAD'])).trim();
  return { mainBranch, mergedCommit };
}
