import { accessSync, constants, existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { delimiter, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { discoverHarnesses, runHarness } from './harnesses.mjs';

/** The Antigravity desktop app and its separate `agy` CLI are different products. */
export function discoverAntigravity(environment = process.env) {
  const pathValue = Object.entries(environment).find(([key]) => key.toLowerCase() === 'path')?.[1] ?? '';
  const candidates = pathValue.split(delimiter).map(value => value.replace(/^"|"$/g, '')).filter(isAbsolute);
  const local = environment.LOCALAPPDATA ?? environment.LocalAppData;
  if (local && isAbsolute(local)) candidates.push(join(local, 'agy', 'bin'));
  const bundled = resolve(import.meta.dirname, '..', '..', 'artifacts', 'antigravity-cli');
  const bundledFolders = new Set();
  try {
    for (const entry of readdirSync(bundled, { withFileTypes: true }).filter(value => value.isDirectory() && /^\d/.test(value.name)).sort((a, b) => b.name.localeCompare(a.name))) {
      const dir = join(bundled, entry.name);
      for (const folder of [dir, join(dir, 'bin'), join(dir, 'agy'), join(dir, 'cli', 'bin')]) { candidates.push(folder); bundledFolders.add(folder); }
    }
  } catch { /* No project-local CLI has been installed. */ }
  let cliPath = null;
  for (const folder of new Set(candidates)) {
    const names = process.platform === 'win32' ? ['agy.exe', ...(bundledFolders.has(folder) ? ['antigravity.exe'] : [])] : ['agy'];
    for (const name of names) {
      const file = join(folder, name);
      try {
        if (!statSync(file).isFile()) continue;
        accessSync(file, process.platform === 'win32' ? constants.F_OK : constants.X_OK); cliPath = file; break;
      } catch { /* Continue searching known executable locations. */ }
    }
    if (cliPath) break;
  }
  const app = local && isAbsolute(local) ? join(local, 'Programs', 'Antigravity', 'Antigravity.exe') : null;
  return { cliAvailable: Boolean(cliPath), cliPath, appPath: app && existsSync(app) ? app : null };
}

/** Read only the bridge's own status; this does not check model login/network. */
export function inspectOrchestrator(root) {
  const required = ['AGENTS.md', 'src/cli.mjs', 'src/workbench-bridge.mjs', 'workbench.patch.yml'];
  const available = required.every(path => existsSync(join(root, path)));
  let bridge = 'offline';
  try {
    const lock = JSON.parse(readFileSync(join(root, '.luyou', 'bridge.lock'), 'utf8'));
    if (!Number.isSafeInteger(lock.pid) || lock.pid < 1) bridge = 'invalid_lock';
    else {
      try { process.kill(lock.pid, 0); bridge = 'running'; }
      catch (error) { bridge = error.code === 'ESRCH' ? 'stale_lock' : 'unverified'; }
    }
  } catch (error) { if (error.code !== 'ENOENT') bridge = 'invalid_lock'; }
  return { root, available, bridge, codexAvailable: discoverHarnesses().some(row => row.id === 'codex' && row.available), antigravity: discoverAntigravity() };
}

export function projectInside(root, project) {
  try {
    const rel = relative(realpathSync.native(root), realpathSync.native(project));
    return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep));
  } catch { return false; }
}

export function managedJob(root, id) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id ?? '')) return null;
  try { return JSON.parse(readFileSync(join(root, '.luyou', 'jobs', id + '.json'), 'utf8')); }
  catch { return null; }
}

export function managerPrompt(task, run, root, options = {}) {
  const path = value => JSON.stringify(resolve(value));
  const actor = options.actor ?? task.manager ?? 'codex';
  const role = options.role ?? 'both';
  const manager = actor === 'antigravity' ? 'Antigravity' : 'Codex';
  const handoff = run.handoffDir;
  const reviewer = options.reviewer ?? (actor === 'antigravity' ? 'antigravity' : 'codex');
  const reviewers = Array.isArray(options.reviewers) && options.reviewers.length ? options.reviewers : (task.chain?.reviewers ?? []);
  const header = `请先阅读 ${path(join(root, 'AGENTS.md'))} 和 ${path(join(root, 'README.md'))}，并遵守目标项目的说明及现有权限。保留已有改动；不要自己代替 DeepSeek 编写任务代码。

目标项目：${path(task.cwd)}
本轮固定的桥接任务 ID：${run.managedJobId}
命令入口：${path(join(root, 'src/cli.mjs'))}
文档交接目录：${path(handoff)}`;

  if (role === 'dispatch') {
    const submitArgs = `--id ${run.managedJobId}、--task-file 指向 task.md${reviewers.length ? '、--reviewers ' + reviewers.join(',') : ''}`;
    const dispatch = run.followup
      ? `这是已有任务的继续指令。先阅读 ${path(run.inputDocument)}，再用 status 查询固定 ID；把修改要求写入交接目录中的新 Markdown 文档，并通过 reply 的 --task-file 发送到原 DeepSeek 会话。不要再运行 submit 或创建新会话。`
      : `先阅读 ${path(run.inputDocument)}，整理任务和验收条件并写入 ${path(join(handoff, 'task.md'))}，再用 node 调用上述 CLI 的 submit，项目路径为目标项目，并且必须传 ${submitArgs}；不要用其他 ID。DeepSeek 会话会显示在其工作台中。`;
    return `你是用户的 ${manager} 总控，这一轮只负责拆解与派工，不负责验收。此任务来自 Jws，DeepSeek 负责实际编码。
${header}
${dispatch}
派发完成后就结束本轮，不要等待执行结果，也不要执行 begin-review 或 review；Jws 会在 DeepSeek 交回后另行启动验收进程。
${task.push ? '推送由 Jws 在验收通过后处理，本轮不要运行 finish。' : '本次不授权提交或推送。'}
若工作台、权限或模型不可用，停止并报告实际阻塞。最后用一句中文说明派发结果和任务 ID。`;
  }

  if (role === 'review') {
    return `你是用户的 ${manager} 验收人（本轮第 ${reviewer} 道独立验收）。DeepSeek 已经交回结果，你的任务是独立判断，不接受总控结论、也不接受 DeepSeek 的自述。
${header}
${run.followup ? `先阅读 ${path(run.inputDocument)}（本轮补充要求）和 ${path(join(handoff, 'task.md'))}。` : `先阅读 ${path(join(handoff, 'requirement.md'))} 和派工文档 ${path(join(handoff, 'task.md'))}。`}
用 status 查询固定 ID 与 lastRound，等 Jws 写出 ${path(join(handoff, 'deepseek-<lastRound>.md'))} 后读取 DeepSeek 的实际结果，再独立检查代码、运行适当检查（构建、测试或针对性验证）。
把验收结论写入 ${path(join(handoff, 'review-' + reviewer + '.md'))}，内容包含结论、发现的问题、实际执行的检查与证据。
然后执行 begin-review 暂存，再把验收报告写成 JSON（reviewer 必须填 ${reviewer}，verdict 只能 pass / needs_changes / blocked，checks 每项带 name、result、evidence），用 review --report 提交。
只有你亲自检查通过才填 pass；发现问题填 needs_changes 并写清具体位置和修法。不要创建初始提交，不要混入用户原有改动，也不要运行 finish。
若工作台或 Git 不可用，说明实际限制并填 blocked。最后用一句中文说明验收结论。`;
  }

  const dispatch = run.followup
    ? `这是已有任务的继续指令。先阅读 ${path(run.inputDocument)}，再用 status 查询固定 ID；继续审查或把修改要求写入交接目录中的新 Markdown 文档，并通过 reply 的 --task-file 发送到原 DeepSeek 会话。不要再运行 submit 或创建新会话。`
    : `先阅读 ${path(run.inputDocument)}，整理任务和验收条件并写入 ${path(join(handoff, 'task.md'))}，再用 node 调用上述 CLI 的 submit，项目路径为目标项目，并且必须传 --id ${run.managedJobId}、--task-file 指向 task.md；不要用其他 ID。DeepSeek 会话会显示在其工作台中。`;
  return `你是用户的 ${manager} 总控。此任务来自 Jws，DeepSeek 负责实际编码，你负责拆解、派发、独立验收和必要时要求返工。
${header}
${dispatch}
各模型之间通过文档交接。用 status 或 wait 只获取状态与 lastRound；到 awaiting_review 后，等 Jws 写出交接目录中的 deepseek-<lastRound>.md，再读取该文档中的 DeepSeek 结果并独立审查代码、运行适当检查。不能以状态查询中的文本或 DeepSeek 返回当作验收通过。问题未解决时，将具体反馈写入交接目录的 Markdown 文件，再通过 reply --task-file 退回同一会话。begin-review 和 review 是记录正式验收的必要步骤，验收报告 reviewer 必须填写 ${reviewer}。若没有可安全验收的 Git 暂存树，说明限制，不要创建初始提交或混入用户原有改动。
${task.push ? '用户已授权本次任务验收通过后提交并推送当前分支；只有代码与检查均通过并且 CLI 的安全条件满足时才运行 finish。' : '本次不授权提交或推送；即使验收通过也不要运行 finish。'}
若工作台、权限、Git、测试或模型不可用，停止并报告实际阻塞，不要声称已经完成。最后中文说明任务 ID、验收结论、实际检查和推送状态。`;
}

/** The manager runs in the bridge workspace with the selected project added. */
export async function runManager(task, run, root, { signal, timeoutMs, onOutput, runner = runHarness, actor = task.manager, role = 'both', reviewer, reviewers } = {}) {
  const chosen = actor === 'antigravity' ? 'antigravity' : 'codex';
  const antigravity = chosen === 'antigravity';
  const agy = antigravity ? discoverAntigravity() : null;
  const adapters = antigravity ? [{ id: 'antigravity', available: Boolean(agy.cliPath), launch: { command: agy.cliPath, prefix: [] }, args: ['--input-format', 'stream-json', '--output-format', 'stream-json', '--sandbox', '--add-dir', task.cwd, '--add-dir', run.handoffDir] }]
    : discoverHarnesses().map(adapter => adapter.id === 'codex'
      ? { ...adapter, args: ['exec', '--skip-git-repo-check', '--sandbox', 'workspace-write', '--add-dir', task.cwd, '--add-dir', run.handoffDir, '--color', 'never', '-'] }
      : adapter);
  const environment = { ...process.env, LUYOU_STATE_DIR: join(root, '.luyou'), LUYOU_ALLOWED_ROOT: resolve(root, '..') };
  delete environment.ELECTRON_RUN_AS_NODE;
  const prompt = managerPrompt(task, run, root, { actor: chosen, role, ...(reviewer ? { reviewer } : {}), ...(reviewers ? { reviewers } : {}) });
  const result = await runner(antigravity ? 'antigravity' : 'codex', prompt, root, { signal, timeoutMs, adapters, onOutput, environment, maxPromptLength: 50_000,
    ...(antigravity ? { inputData: JSON.stringify({ event: 'user', message: { content: prompt } }) + '\n', outputLimit: 1_000_000 } : {}) });
  if (!antigravity || result.exitCode !== 0) return result;
  let final;
  for (const line of String(result.stdout ?? '').split(/\r?\n/)) {
    try { const event = JSON.parse(line); if (event.event === 'result') final = event.result; } catch { /* Ignore non-result diagnostics, but require a terminal event. */ }
  }
  if (!final || final.status !== 'SUCCESS' || typeof final.response !== 'string') throw new Error('Antigravity 未返回成功结果：' + String(final?.error ?? '缺少有效的结果事件').slice(0, 1000));
  return { ...result, stdout: final.response, conversationId: final.conversation_id ?? null };
}
