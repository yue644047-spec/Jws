import { resolve, join } from 'node:path';
import { WorkbenchService } from '../desktop/core/service.mjs';

const root = resolve(import.meta.dirname, '..');
const service = new WorkbenchService({ root, dataDir: join(root, 'artifacts/workbench-kernel-check') });
try {
  console.log(JSON.stringify(await service.checkKernel()));
  if (process.argv.includes('--run') || process.argv.includes('--delegate')) {
    const delegate = process.argv.includes('--delegate');
    const { task } = service.createTask({ prompt: delegate ? '这是委派链路验证。必须先调用 workbench_harnesses，再用 workbench_delegate 委派给 codex。给 Codex 的指令是：不要调用工具、不要读写文件，只输出 CODEX_WORKBENCH_OK。你收到工具结果后，只回报 Codex 的实际退出码和实际回复；失败则明确报告原因。' : '这是工作台接入验证。不要调用工具，不读写文件。只用中文回复一句：DSH 工作台连接正常。', cwd: root, allowedHarnesses: delegate ? ['codex'] : [], target: delegate ? 'codex' : 'auto' });
    await service.tick();
    await Promise.all([...service.running.values()].map(control => control.done));
    const run = service.detail(task.id).runs[0];
    console.log(JSON.stringify({ status: run.status, output: run.output, error: run.error, delegations: run.events.filter(event => event.text.startsWith('委派给 ')) }));
    if (run.status !== 'completed' || (delegate && !run.events.some(event => event.text === '委派给 codex' && event.exitCode === 0))) process.exitCode = 1;
  }
} catch (error) {
  console.error(String(error.message).replace(/sk-[\w-]{8,}/gi, '[已隐藏密钥]').replace(/(Bearer\s+)[^\s"']+/gi, '$1[已隐藏]'));
  process.exitCode = 1;
} finally { await service.stop(); }
