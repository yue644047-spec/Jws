import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  buildLocalAgentSystemPrompt,
  discoverLocalProjectAgents,
  inspectLocalProjectAgent,
  matchLocalProjectAgentIntent,
  matchLocalProjectAgentIntents,
  resolveLocalProjectDir,
} from '../server/local-project-agents.ts';
import {
  createIsolatedProjectToolRegistry,
  handleLocalAgentsMcpRequest,
} from '../server/local-agents-mcp.ts';

test('discoverLocalProjectAgents, inspectLocalProjectAgent, and path confinement work cleanly', async t => {
  const root = mkdtempSync(join(tmpdir(), 'jws-local-agents-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 40 }));

  const resumeDir = join(root, 'resume');
  mkdirSync(join(resumeDir, '.agents', 'skills', 'resume-optimizer'), { recursive: true });
  writeFileSync(
    join(resumeDir, 'AGENTS.md'),
    '# resume 工作区约定\n\n## 你在这个目录里的身份\n简历优化师，绝不编造数字。\n',
    'utf8',
  );
  writeFileSync(
    join(resumeDir, '.agents', 'skills', 'resume-optimizer', 'SKILL.md'),
    '---\nname: resume-optimizer\n---\n按 STAR 法则润色简历。\n',
    'utf8',
  );
  writeFileSync(join(resumeDir, 'check.cmd'), '@echo off\necho OK\n', 'utf8');

  const plainDir = join(root, 'plain-folder');
  mkdirSync(plainDir, { recursive: true });

  const discovered = discoverLocalProjectAgents(root);
  assert.equal(discovered.length, 1);
  assert.equal(discovered[0]!.id, 'resume');
  assert.equal(discovered[0]!.hasAgentsDoc, true);
  assert.deepEqual(discovered[0]!.skills, ['resume-optimizer']);
  assert.ok(discovered[0]!.scripts.includes('check.cmd'));

  const allDirs = discoverLocalProjectAgents(root, { includeAll: true });
  assert.equal(allDirs.length, 2);

  const detail = inspectLocalProjectAgent(root, 'resume');
  assert.match(detail.agentsDocContent, /简历优化师/);
  assert.equal(detail.skillDetails.length, 1);
  const sysPrompt = buildLocalAgentSystemPrompt(detail, true);
  assert.match(sysPrompt, /严格只读/);
  assert.match(sysPrompt, /STAR 法则/);

  assert.throws(() => resolveLocalProjectDir(root, '../escape'), /不合法/);
  assert.throws(() => resolveLocalProjectDir(root, 'not-exists'), /未找到/);

  const roRegistry = createIsolatedProjectToolRegistry(resumeDir, root, true);
  const roNames = roRegistry.definitions().map(d => d.function.name);
  assert.ok(roNames.includes('read_file'));
  assert.equal(roNames.includes('write_file'), false);
  assert.equal(roNames.includes('run_command'), false);
  assert.equal(roNames.includes('invoke_local_agent'), false);
});

test('local-agents stdio MCP server handles initialize, tools/list, and tools/call over real stdio', async t => {
  const root = mkdtempSync(join(tmpdir(), 'jws-mcp-stdio-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 40 }));

  const demoDir = join(root, 'demo-agent');
  mkdirSync(demoDir, { recursive: true });
  writeFileSync(join(demoDir, 'AGENTS.md'), '# Demo Agent\n\n## 角色定位\n测试本地代理。\n', 'utf8');

  const mcpEntry = resolve(process.cwd(), 'workbench/mcp/local-agents-mcp.mjs');
  const child = spawn(process.execPath, [mcpEntry], {
    env: { ...process.env, JWS_PROJECTS_ROOT: root },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  t.after(() => {
    child.kill();
  });

  let pendingBuf = '';
  const pendingResolvers: Array<(msg: Record<string, unknown>) => void> = [];
  child.stdout.on('data', (chunk: Buffer) => {
    pendingBuf += chunk.toString('utf8');
    let nl = pendingBuf.indexOf('\n');
    while (nl !== -1) {
      const line = pendingBuf.slice(0, nl).trim();
      pendingBuf = pendingBuf.slice(nl + 1);
      if (line) {
        const parsed = JSON.parse(line) as Record<string, unknown>;
        const next = pendingResolvers.shift();
        if (next) next(parsed);
      }
      nl = pendingBuf.indexOf('\n');
    }
  });

  const rpc = (payload: Record<string, unknown>): Promise<Record<string, unknown>> =>
    new Promise((resolveRpc, rejectRpc) => {
      const timer = setTimeout(() => rejectRpc(new Error(`MCP 响应超时: ${String(payload.method)}`)), 10_000);
      pendingResolvers.push(msg => {
        clearTimeout(timer);
        resolveRpc(msg);
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...payload })}\n`);
    });

  const initRes = await rpc({ id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } });
  const initResult = initRes.result as { serverInfo: { name: string } };
  assert.equal(initResult.serverInfo.name, 'jws-local-agents');

  const listToolsRes = await rpc({ id: 2, method: 'tools/list' });
  const toolNames = ((listToolsRes.result as { tools: Array<{ name: string }> }).tools).map(x => x.name);
  assert.deepEqual(toolNames, [
    'list_local_agents',
    'inspect_local_agent',
    'run_local_agent_command',
    'invoke_local_agent',
  ]);

  const callListRes = await rpc({
    id: 3,
    method: 'tools/call',
    params: { name: 'list_local_agents', arguments: {} },
  });
  const callText = ((callListRes.result as { content: Array<{ text: string }> }).content[0]?.text) ?? '';
  assert.match(callText, /demo-agent/);

  const cmdRes = await rpc({
    id: 4,
    method: 'tools/call',
    params: { name: 'run_local_agent_command', arguments: { target: 'demo-agent', command: 'echo MCP_LOCAL_OK' } },
  });
  const cmdText = ((cmdRes.result as { content: Array<{ text: string }> }).content[0]?.text) ?? '';
  assert.match(cmdText, /MCP_LOCAL_OK/);

  // 测试自定义 invokeAi 钩子
  const invokeRes = await handleLocalAgentsMcpRequest(
    {
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'invoke_local_agent', arguments: { target: 'demo-agent', task: '检查状态', readOnly: true } },
    },
    {
      projectsRoot: root,
      invokeAi: async ({ target, task, readOnly }) => `INVOKED:${target}:${task}:${String(readOnly)}`,
    },
  );
  assert.ok(invokeRes);
  const invokeText = ((invokeRes.result as { content: Array<{ text: string }> }).content[0]?.text) ?? '';
  assert.equal(invokeText, 'INVOKED:demo-agent:检查状态:true');
});

test('smoke test against real D:\\app\\resume when present (strictly read-only)', () => {
  const resumePath = 'D:\\app\\resume';
  if (!existsSync(resumePath)) return;
  const list = discoverLocalProjectAgents('D:\\app');
  const resume = list.find(item => item.id.toLowerCase() === 'resume');
  assert.ok(resume, '应能在 D:\\app 下自动发现 resume 本地项目 Agent');
  assert.equal(resume.hasAgentsDoc, true);
  const detail = inspectLocalProjectAgent('D:\\app', 'resume');
  assert.match(detail.agentsDocContent, /简历/);

  // 意图识别：说“帮我写一份简历”应自动命中 resume；普通前端编码不误触发；在 resume 自身目录内不套娃唤醒
  const hit = matchLocalProjectAgentIntent('D:\\app', '帮我写一份简历，顺便看看投递岗位匹配度', 'D:\\app\\Jws');
  assert.ok(hit);
  assert.equal(hit.agent.id, 'resume');
  assert.ok(hit.matchedKeywords.includes('简历'));

  const unrelated = matchLocalProjectAgentIntent('D:\\app', '帮我修一下这个按钮的 CSS 样式和报错', 'D:\\app\\Jws');
  assert.equal(unrelated, null);

  const selfSkip = matchLocalProjectAgentIntent('D:\\app', '帮我写一份简历', 'D:\\app\\resume');
  assert.equal(selfSkip, null);

  // 多领域全目录泛化识别：标书 / 公文 / 报销 / 面试
  const bidHits = matchLocalProjectAgentIntents('D:\\app', '帮我写一份政府项目标书', 'D:\\app\\Jws', 3);
  assert.ok(bidHits.some(h => h.agent.id === 'bidcompliance' || h.agent.id === 'AI标书'), '说“帮我写标书”应命中本地标书项目');
  if (existsSync('D:\\app\\AI2Write')) {
    const govHit = matchLocalProjectAgentIntent('D:\\app', '帮我写一份请示公文', 'D:\\app\\Jws');
    assert.equal(govHit?.agent.id, 'AI2Write');
  }
  if (existsSync('D:\\app\\baoxiao')) {
    const expHit = matchLocalProjectAgentIntent('D:\\app', '帮我处理一下差旅费报销发票', 'D:\\app\\Jws');
    assert.equal(expHit?.agent.id, 'baoxiao');
  }
});
