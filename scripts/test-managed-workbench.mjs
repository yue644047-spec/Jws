// Isolated integration: real DeepSeek workbench + bridge + Jws, with a local
// mock model and a scripted coordinator. No user projects or remote Git are used.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { WorkbenchService } from '../desktop/core/service.mjs';

const jws = resolve(import.meta.dirname, '..');
const luyou = resolve(jws, '..', 'luyou');
const dsh = resolve(jws, '..', 'deepseek-harness');
const { startMockLlmServer } = await import(pathToFileURL(join(dsh, 'packages/test-support/llm-mock-server/lib/index.js')).href);
const root = await mkdtemp(join(tmpdir(), 'jws-managed-smoke-'));
const bridge = join(root, 'luyou'), state = join(bridge, '.luyou'), project = join(root, 'project');
let mock, child, service, exited = false, diagnostic = '';

async function until(check, description) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (exited) throw new Error('工作台提前退出：' + description);
    const result = await check(); if (result) return result;
    await delay(250);
  }
  throw new Error('等待超时：' + description);
}
async function freePort() {
  const server = createServer();
  await new Promise((done, reject) => server.once('error', reject).listen(0, '127.0.0.1', done));
  const port = server.address().port;
  await new Promise((done, reject) => server.close(error => error ? reject(error) : done()));
  return port;
}
function cli(...args) {
  return JSON.parse(execFileSync(process.execPath, [join(luyou, 'src/cli.mjs'), ...args], {
    cwd: bridge, encoding: 'utf8', windowsHide: true,
    env: { ...process.env, LUYOU_STATE_DIR: state, LUYOU_ALLOWED_ROOT: root }
  }));
}
async function settle() {
  await service.tick();
  await Promise.all([...service.running.values()].map(control => control.done));
}

try {
  await mkdir(project, { recursive: true }); await mkdir(bridge, { recursive: true });
  mock = await startMockLlmServer({ sequence: ['success'], repeatLast: true, successText: 'JWS_BRIDGE_SMOKE_OK', apiKey: 'test-key' });
  const patch = join(root, 'bridge.patch.yml');
  await writeFile(patch, [
    '- id: session-log-deepseek', '  config:', '    enabled: false', '- insert:',
    '    - id: jws-integration-bridge',
    `      name: ${JSON.stringify(pathToFileURL(join(luyou, 'src/workbench-bridge.mjs')).href)}`,
    '      config:', `        stateDir: ${JSON.stringify(state)}`,
    `        allowedRoot: ${JSON.stringify(root)}`, '        pollMs: 250', ''
  ].join('\n'));
  const environment = { ...process.env };
  for (const key of Object.keys(environment)) if (/KEY|TOKEN|SECRET|PASSWORD|COOKIE|CREDENTIAL|PROXY/i.test(key)) delete environment[key];
  Object.assign(environment, { DSH_HOME: join(root, 'home'), DSH_TELEMETRY_MODE: 'DISABLED', DSH_TELEMETRY_DISABLED: '1', DEEPSEEK_API_KEY: 'test-key', DEEPSEEK_BASE_URL: `${mock.baseURL}/v1` });
  child = spawn(process.execPath, [join(dsh, 'apps/cli/lib/bin.js'), 'web', '--patch', patch, '--port', String(await freePort()), '--no-open'], { cwd: root, env: environment, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  child.once('exit', () => { exited = true; });
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => {
    for (const line of String(chunk).split('\n')) if (/jws-integration|luyou|error|failed/i.test(line)) diagnostic += line.replace(/token=[^\s]+/gi, 'token=[redacted]') + '\n';
  });
  await until(async () => { try { await readFile(join(state, 'bridge.lock')); return true; } catch { return false; } }, '桥接启动');

  let firstId, firstRound;
  const runner = async (_name, prompt) => {
    const id = prompt.match(/本轮固定的桥接任务 ID：([a-f0-9-]{36})/)?.[1]; assert.ok(id);
    const current = service.state.runs.find(run => run.managedJobId === id && run.status === 'running');
    assert.ok(current?.inputDocument); assert.ok((await readFile(current.inputDocument, 'utf8')).trim());
    const file = join(current.handoffDir, firstId ? 'feedback-' + current.id + '.md' : 'task.md');
    await writeFile(file, '请只回复测试标记，不要修改文件。');
    if (!firstId) {
      firstId = id;
      const job = cli('submit', '--id', id, '--project', project, '--task-file', file, '--title', 'Jws 联调');
      assert.equal(job.id, id);
    } else {
      assert.equal(id, firstId); assert.match(prompt, /不要再运行 submit/);
      cli('reply', '--id', id, '--task-file', file);
    }
    const finished = await until(async () => {
      const job = cli('status', '--id', id);
      if (['failed', 'interrupted'].includes(job.state)) throw new Error('工作台任务失败：' + job.error);
      return job.state === 'awaiting_review' && job.lastRound !== firstRound && job;
    }, 'DeepSeek 模拟轮次');
    assert.equal(finished.project.toLowerCase(), (await realpath(project)).toLowerCase(), '测试项目路径不一致');
    assert.equal(finished.project.toLowerCase(), service.state.tasks[0].cwd.toLowerCase(), 'Jws 保存的项目路径不一致');
    firstRound = finished.lastRound;
    return { exitCode: 0, stdout: 'DeepSeek 已返回；尚未进行实际验收。' };
  };
  service = new WorkbenchService({ root: jws, dataDir: join(root, 'data'), projectsBoundary: root, orchestratorRoot: bridge, managerRunner: runner, orchestratorInspector: () => ({ available: true, codexAvailable: true, bridge: 'running' }) });
  const { task } = service.createTask({ workflow: 'managed', cwd: project, prompt: '联调任务', push: false });
  await settle();
  let run = service.detail(task.id).runs[0];
  assert.ok(run.managed, '工作台任务未关联：' + (run.error ?? run.status));
  assert.equal(run.status, 'needs_attention'); assert.equal(run.managed.lastResponse, 'JWS_BRIDGE_SMOKE_OK');
  assert.equal(run.managed.sessionId, 'session-' + firstId);
  assert.match(await readFile(run.managed.workerDocument, 'utf8'), /JWS_BRIDGE_SMOKE_OK/);
  service.act(task.id, { action: 'followup', prompt: '继续处理' }); await settle();
  run = service.detail(task.id).runs[0];
  assert.ok(run.managed, '返工任务未关联：' + (run.error ?? run.status));
  assert.equal(run.status, 'needs_attention'); assert.equal(run.managedJobId, firstId); assert.equal(run.managed.lastResponse, 'JWS_BRIDGE_SMOKE_OK');
  assert.ok(mock.requests.length >= 2);
  console.log('Jws → 桥接 → 真实工作台模拟模型 → 原会话返工与状态回传：通过。');
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  if (diagnostic) console.error(diagnostic.slice(-2500));
  process.exitCode = 1;
} finally {
  if (service) await service.stop();
  if (child && !exited) {
    child.kill('SIGTERM');
    await Promise.race([new Promise(done => child.once('exit', done)), delay(5000)]);
  }
  if (mock) await mock.close();
  const actual = await realpath(root);
  assert.equal(dirname(actual).toLowerCase(), (await realpath(tmpdir())).toLowerCase());
  assert.ok(basename(actual).startsWith('jws-managed-smoke-'));
  await rm(actual, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
}
