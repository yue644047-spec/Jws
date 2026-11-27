import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseEnv } from 'node:util';

export function inspectKernel(root) {
  const required = ['apps/cli/lib/bin.js', 'packages/sdk/client/lib/index.js', 'packages/core/tools/lib/index.js'];
  const missing = required.filter(path => !existsSync(join(root, path)));
  let version = null;
  try { version = JSON.parse(readFileSync(join(root, 'apps/cli/package.json'), 'utf8')).version ?? null; } catch { /* Invalid roots are surfaced below. */ }
  let credentials = Boolean(process.env.DEEPSEEK_API_KEY);
  const envFile = join(root, '.env');
  if (existsSync(envFile)) {
    try { credentials ||= Boolean(parseEnv(readFileSync(envFile, 'utf8')).DEEPSEEK_API_KEY); } catch { /* The connection check reports malformed environment files. */ }
  }
  return { available: missing.length === 0 && Boolean(version), version, root, credentials, missing };
}

/** Load the user's same-version SDK and launch only its supported sdk profile. */
export async function createKernel(settings, paths, task) {
  const status = inspectKernel(settings.kernelRoot);
  if (!status.available) throw new Error('DSH 内核构建产物不完整，请在设置中选择已构建的 deepseek-harness');
  const { DeepSeekHarness } = await import(pathToFileURL(join(settings.kernelRoot, 'packages/sdk/client/lib/index.js')).href);
  const environment = { ...process.env };
  const envFile = join(settings.kernelRoot, '.env');
  if (existsSync(envFile)) Object.assign(environment, parseEnv(readFileSync(envFile, 'utf8')));
  delete environment.ELECTRON_RUN_AS_NODE;
  Object.assign(environment, {
    WORKBENCH_DSH_ROOT: settings.kernelRoot,
    WORKBENCH_TASK_CWD: task.cwd,
    WORKBENCH_ALLOWED_HARNESSES: JSON.stringify(task.allowedHarnesses),
    DSH_PERMISSION_MODE: 'workspace-write'
  });
  return new DeepSeekHarness({
    dshBin: join(settings.kernelRoot, 'apps/cli/lib/bin.js'),
    dshHome: paths.kernelHome,
    profile: 'sdk', patches: [paths.patch],
    cwd: task.cwd, processCwd: settings.kernelRoot,
    env: environment, provider: settings.provider, model: settings.model,
    maxTokens: settings.maxTokens, initializeTimeoutMs: 30_000,
    shutdownTimeoutMs: 1500, disposeEofGraceMs: 4000, disposeGraceMs: 3000
  });
}

export function taskPrompt(task, run) {
  const routing = task.target === 'auto'
    ? '由你判断直接完成，或先调用 workbench_harnesses，再用 workbench_delegate 委派合适的已安装工具。'
    : `用户指定执行工具 ${task.target}。先用 workbench_harnesses 确认可用，再用 workbench_delegate 调用它；若不可用，应明确报告，不能改用其他工具冒充。`;
  return `你是用户个人工作台的 DSH 统筹。工作区：${task.cwd}。${routing}
只执行这次交办的范围。需要人工交互时说明卡在哪一步，不绕过工具的权限设置。不要自行创建周期任务；工作台负责定时。按中文返回结果，注明实际产物、验证结果和未完成项。不要把计划或工具退出码当作工作已经完成的依据。
${run.followup ? '这是同一会话的补充指令。' : ''}
用户交办：\n${run.prompt}${task.inputDocument ? '\n\n【需求文档：' + task.inputDocument.name + '】\n' + task.inputDocument.content : ''}`;
}
