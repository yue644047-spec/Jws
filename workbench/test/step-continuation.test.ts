import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { runStandaloneDeepSeekAgent } from '../server/deepseek-agent.ts';
import { resolveStudioConfig } from '../server/config.ts';
import type { PipelineRunners } from '../server/runners.ts';
import { StudioService } from '../server/studio.ts';
import { LiveWorkspaceMonitor } from '../server/watcher.ts';

async function until(check: () => boolean) {
  const end = Date.now() + 5000;
  while (!check()) { if (Date.now() > end) throw new Error('等待执行状态超时'); await new Promise(resolve => setTimeout(resolve, 10)); }
}
function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'jws-step-continuation-'));
  const cwd = join(root, 'project'); mkdirSync(cwd);
  const config = resolveStudioConfig({ jwsRoot: root, projectsRoot: root, hubDataDir: join(root, 'hub'), studioDataDir: join(root, 'studio') });
  const monitors: LiveWorkspaceMonitor[] = [];
  t.after(async () => { for (const monitor of monitors) monitor.dispose(); await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); });
  const service = (runners: PipelineRunners) => { const monitor = new LiveWorkspaceMonitor(); monitors.push(monitor); return new StudioService(config, runners, monitor, undefined, null); };
  return { root, cwd, config, service };
}
interface Payload { tools?: unknown[]; messages: Array<{ role: string; content?: string; tool_call_id?: string }> }
const toolReply = (name: string, args: unknown, id: string) => ({ choices: [{ finish_reason: 'tool_calls', message: { content: '', tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] } }] });
const finalReply = (content: string) => ({ choices: [{ finish_reason: 'stop', message: { content } }] });
async function model(t: TestContext, reply: (payload: Payload, turn: number) => unknown) {
  const payloads: Payload[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const payload = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Payload;
    payloads.push(payload); res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(reply(payload, payloads.length)));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
  return { payloads, origin: `http://127.0.0.1:${(server.address() as { port: number }).port}` };
}

test('step limits automatically continue within the original tool context and do not repeat writes', async t => {
  const f = fixture(t);
  const api = await model(t, (_payload, turn) => turn === 1 ? toolReply('write_file', { path: 'result.txt', content: 'context-proof' }, 'write-once')
    : turn <= 3 ? toolReply('read_file', { path: 'result.txt' }, `read-${turn}`) : finalReply('已核对文件并完成'));
  const events: string[] = [];
  const result = await runStandaloneDeepSeekAgent({ cwd: f.cwd, prompt: '写入并核对文件', apiKey: 'test', baseUrl: api.origin, model: 'test', timeoutMs: 5000, maxSteps: 2, onEvent: event => events.push(event.text) });
  assert.equal(result.truncated, false); assert.equal(result.continuationsUsed, 1); assert.equal(result.stepsUsed, 4);
  assert.ok(events.some(text => text.includes('自动续接第 1/2 次')));
  assert.equal(events.filter(text => text.startsWith('已执行') && text.includes('自动续接')).length, 1);
  assert.equal(api.payloads.length, 4);
  assert.equal(api.payloads[2]?.messages.filter(message => message.tool_call_id === 'write-once').length, 1);
  assert.ok(api.payloads[3]?.messages.some(message => message.role === 'tool' && message.content?.includes('context-proof')));
  assert.equal(readFileSync(join(f.cwd, 'result.txt'), 'utf8'), 'context-proof');
});

test('exhausting automatic continuations saves a checkpoint and never trusts a success claim in the summary', async t => {
  const f = fixture(t);
  const api = await model(t, (payload, turn) => payload.tools?.length ? toolReply('list_dir', {}, `read-${turn}`) : finalReply('全部完成'));
  const result = await runStandaloneDeepSeekAgent({ cwd: f.cwd, prompt: '检查目录', apiKey: 'test', baseUrl: api.origin, model: 'test', timeoutMs: 5000, maxSteps: 1, maxContinuations: 1 });
  assert.equal(api.payloads.length, 3);
  assert.equal(result.truncated, true); assert.equal(result.stopReason, 'step_limit');
  assert.equal(result.stepsUsed, 2); assert.equal(result.continuationsUsed, 1);
  assert.equal(api.payloads[2]?.tools, undefined);
});

test('cancelling at a continuation boundary prevents another model request', async t => {
  const f = fixture(t); const controller = new AbortController();
  const api = await model(t, (_payload, turn) => toolReply('list_dir', {}, `read-${turn}`));
  await assert.rejects(runStandaloneDeepSeekAgent({ cwd: f.cwd, prompt: '检查', apiKey: 'test', baseUrl: api.origin, model: 'test', timeoutMs: 5000, maxSteps: 1, signal: controller.signal,
    onEvent: event => { if (event.text.includes('自动续接第')) controller.abort(); },
  }));
  assert.equal(api.payloads.length, 1);
});

test('cancelling during the final checkpoint is not swallowed as a truncated result', async t => {
  const f = fixture(t); const controller = new AbortController();
  const api = await model(t, (_payload, turn) => toolReply('list_dir', {}, `read-${turn}`));
  await assert.rejects(runStandaloneDeepSeekAgent({ cwd: f.cwd, prompt: '检查', apiKey: 'test', baseUrl: api.origin, model: 'test', timeoutMs: 5000, maxSteps: 1, maxContinuations: 0, signal: controller.signal,
    onEvent: event => { if (event.text.includes('正在保存未完成进展')) controller.abort(); },
  }));
  assert.equal(api.payloads.length, 1);
});

test('chat only pauses after all continuation batches and resumes from its saved progress', async t => {
  const f = fixture(t); let runs = 0; let resumeHistory = '';
  const studio = f.service({ async runCodex() { throw new Error('不应进入规划'); }, async runAntigravity() { throw new Error('不应进入验收'); }, async dispose() {},
    async runDeepSeek(request) {
      runs++;
      if (runs === 1) return { finalResponse: 'checkpoint-proof：已修改文件，待验证', finishReason: 'length', truncated: true, stepsUsed: 108, continuationsUsed: 2, stopReason: 'step_limit' };
      resumeHistory = JSON.stringify(request.history); return { finalResponse: '已完成验证', finishReason: 'stop' };
    },
  });
  const thread = studio.createThread({ cwd: f.cwd, mode: 'chat' }); studio.sendMessage(thread.id, { text: '完成修改和验证' });
  await until(() => thread.status !== 'running');
  assert.equal(thread.status, 'waiting_human'); assert.equal(thread.interruptKind, 'dev_truncated'); assert.match(thread.pauseReason ?? '', /108.*2/);
  studio.resumeThread(thread.id); await until(() => thread.status !== 'running');
  assert.equal(thread.status, 'completed'); assert.match(resumeHistory, /checkpoint-proof/); assert.equal(thread.pauseReason, null);
});

test('a pipeline does not start another set of batches after the engine exhausted its step budget', async t => {
  const f = fixture(t); let runs = 0; let reviews = 0;
  const studio = f.service({ async runCodex() { return '实施计划'; }, async runAntigravity() { reviews++; return 'DECISION: PASS'; }, async dispose() {},
    async runDeepSeek() { runs++; return { finalResponse: '还没有收尾', finishReason: 'length', truncated: true, stepsUsed: 108, continuationsUsed: 2, stopReason: 'step_limit' }; },
  });
  const thread = studio.createThread({ cwd: f.cwd, mode: 'pipeline' }); studio.sendMessage(thread.id, { text: '完成开发' });
  await until(() => thread.status !== 'running');
  assert.equal(thread.status, 'waiting_human'); assert.equal(runs, 1); assert.equal(reviews, 0); assert.match(thread.pauseReason ?? '', /2 次自动续接/);
});

test('autopilot pauses an incomplete child and resumes after restart without repeating completed children', async t => {
  const f = fixture(t); let plans = 0; let first = 0; let second = 0; let third = 0; let resumedHistory = '';
  const runners: PipelineRunners = { async runCodex() { throw new Error('不应启动研发流水线'); }, async runAntigravity() { throw new Error('不应启动验收'); }, async dispose() {},
    async runDeepSeek(request) {
      if (request.disableTools) { plans++; return { finalResponse: JSON.stringify({ overview: '按原计划推进', tasks: [{ title: '第一步', goal: '创建文件' }, { title: '第二步', goal: '完成实现' }, { title: '第三步', goal: '运行验证' }] }), finishReason: 'stop' }; }
      if (request.prompt.includes('【第一步】')) { first++; return { finalResponse: '已创建文件', finishReason: 'stop' }; }
      if (request.prompt.includes('【第二步】')) {
        second++;
        if (second === 1) return { finalResponse: 'partial-child-proof：还需要完成实现', finishReason: 'length', truncated: true, stopReason: 'step_limit', stepsUsed: 108, continuationsUsed: 2 };
        resumedHistory = JSON.stringify(request.history); return { finalResponse: '实现已完成', finishReason: 'stop' };
      }
      third++; return { finalResponse: '已完成验证', finishReason: 'stop' };
    },
  };
  const initial = f.service(runners); const thread = initial.createThread({ cwd: f.cwd, mode: 'autopilot' }); initial.sendMessage(thread.id, { text: '完成开发与验证' });
  await until(() => thread.status !== 'running');
  assert.equal(thread.status, 'waiting_human'); assert.equal(first, 1); assert.equal(second, 1); assert.equal(third, 0);
  assert.equal(thread.stages[1]?.status, 'completed'); assert.equal(thread.stages[2]?.status, 'failed'); assert.equal(thread.stages[3]?.status, 'pending');
  const children = initial.listThreads().filter(child => child.parentId === thread.id).map(child => child.id).sort();
  const restarted = f.service(runners); const restored = restarted.getThread(thread.id); restarted.resumeThread(thread.id);
  await until(() => restored.status !== 'running');
  assert.equal(restored.status, 'completed'); assert.equal(plans, 1); assert.equal(first, 1); assert.equal(second, 2); assert.equal(third, 1);
  assert.match(resumedHistory, /partial-child-proof/);
  assert.deepEqual(restarted.listThreads().filter(child => child.parentId === thread.id).map(child => child.id).sort(), children);
  assert.ok(restored.stages.every(stage => stage.status === 'completed'));
});
