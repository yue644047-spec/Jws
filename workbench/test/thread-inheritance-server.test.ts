import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { resolveStudioConfig } from '../server/config.ts';
import type { PipelineRunners } from '../server/runners.ts';
import { MAX_INHERITED_ANCESTOR_DEPTH, StudioService } from '../server/studio.ts';
import { LiveWorkspaceMonitor } from '../server/watcher.ts';

function initTempGitRepo(root: string): string {
  const repo = join(root, 'nested-project');
  mkdirSync(repo, { recursive: true });
  execFileSync('git', ['init'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@jws.local'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'JwsTest'], { cwd: repo, stdio: 'ignore' });
  writeFileSync(join(repo, 'app.ts'), 'export const v = 1;\n', 'utf8');
  execFileSync('git', ['add', '-A'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' });
  return repo;
}

async function waitForThreadSettled(studio: StudioService, id: string, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const t = studio.getThread(id);
    if (t.status !== 'running') return t;
    await new Promise(r => setTimeout(r, 20));
  }
  throw new Error('Thread did not settle in time');
}

/** 记录每一次发往 DeepSeek 的 prompt，便于断言注入内容。 */
function createRecordingRunners(prompts: string[]): PipelineRunners {
  return {
    async runCodex() { return 'unused'; },
    async runAntigravity() { return 'unused'; },
    async runDeepSeek(req) {
      prompts.push(req.prompt);
      if (req.disableTools && req.prompt.includes('【母对话完整记录】')) {
        const title = /母对话「(.+?)」/u.exec(req.prompt)?.[1] ?? '未知';
        return { finalResponse: `${title} 的摘要：继承约束-保持唯一出口。`, finishReason: 'stop' };
      }
      return { finalResponse: '已结合上游记忆继续推进。', finishReason: 'stop' };
    },
    async dispose() {},
  };
}

test('多层会话树：每一层祖先的摘要都会注入，直接父级片段排在最后', async () => {
  const root = mkdtempSync(join(tmpdir(), 'jws-nested-'));
  const monitor = new LiveWorkspaceMonitor();
  try {
    const repo = initTempGitRepo(root);
    const config = resolveStudioConfig({ jwsRoot: repo, projectsRoot: root, studioDataDir: join(root, '.studio') });
    const prompts: string[] = [];
    const studio = new StudioService(config, createRecordingRunners(prompts), monitor);

    const grand = studio.createThread({ cwd: repo, title: '祖父会话', mode: 'chat' });
    studio.sendMessage(grand.id, { text: '约束：保持唯一出口', mode: 'chat' });
    await waitForThreadSettled(studio, grand.id);

    const parent = studio.createThread({ parentId: grand.id, title: '父会话' });
    studio.sendMessage(parent.id, { text: '父级补充：不要新增依赖', mode: 'chat' });
    await waitForThreadSettled(studio, parent.id);

    const child = studio.createThread({ parentId: parent.id, title: '孙会话' });
    studio.sendMessage(child.id, { text: '在当前约束下继续', mode: 'chat' });
    await waitForThreadSettled(studio, child.id);

    const childPrompt = prompts.filter(p => p.includes('在当前约束下继续')).at(-1) ?? '';
    assert.match(childPrompt, /【母对话「祖父会话」内容总结（基于 2 条记录）】/);
    assert.match(childPrompt, /【母对话「父会话」内容总结（基于 2 条记录）】/);
    assert.ok(
      childPrompt.indexOf('祖父会话 的摘要') < childPrompt.indexOf('父会话 的摘要'),
      '祖先摘要应由远到近注入',
    );
    assert.match(childPrompt, /【直接母对话「父会话」关键原文摘录】/);
    assert.ok(
      childPrompt.indexOf('父会话 的摘要') < childPrompt.indexOf('【直接母对话「父会话」关键原文摘录】'),
      '直接父级原文片段排在摘要之后',
    );
    // 未超过软上限时不出现省略提示。
    assert.ok(!childPrompt.includes('【继承说明】'), '三层嵌套不应触发继承省略说明');
  } finally {
    monitor.dispose();
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('超过继承软上限时，注入上下文显式声明被省略的层数', async () => {
  const root = mkdtempSync(join(tmpdir(), 'jws-nested-cap-'));
  const monitor = new LiveWorkspaceMonitor();
  try {
    const repo = initTempGitRepo(root);
    const config = resolveStudioConfig({ jwsRoot: repo, projectsRoot: root, studioDataDir: join(root, '.studio') });
    const prompts: string[] = [];
    const studio = new StudioService(config, createRecordingRunners(prompts), monitor);

    // 构建 cap + 2 层链路，最深的会话拥有 cap + 1 个祖先。
    const total = MAX_INHERITED_ANCESTOR_DEPTH + 2;
    let parentId: string | null = null;
    let leafId = '';
    for (let i = 1; i <= total; i += 1) {
      const created = studio.createThread({
        ...(parentId ? { parentId } : {}),
        cwd: repo,
        title: `第${i}层会话`,
        mode: 'chat',
      });
      studio.sendMessage(created.id, { text: `第${i}层结论：保持第${i}层约定`, mode: 'chat' });
      await waitForThreadSettled(studio, created.id);
      parentId = created.id;
      leafId = created.id;
    }

    const leafPrompt = prompts
      .filter(p => p.includes(`第${total}层结论：保持第${total}层约定`))
      .at(-1) ?? '';
    const expectedOmitted = total - 1 - MAX_INHERITED_ANCESTOR_DEPTH;
    assert.match(
      leafPrompt,
      new RegExp(`【继承说明】本会话上游还有 ${expectedOmitted} 层更早的母对话，超出单次继承深度上限（${MAX_INHERITED_ANCESTOR_DEPTH} 层）`),
      '超过软上限时应直接告知模型省略了多少层',
    );
    // 最近的 12 层仍然逐层总结注入。
    assert.match(leafPrompt, new RegExp(`【母对话「第${total - 1}层会话」内容总结`));
    assert.match(leafPrompt, new RegExp(`【母对话「第${expectedOmitted + 1}层会话」内容总结`));
    assert.ok(
      !leafPrompt.includes('【母对话「第1层会话」内容总结'),
      '超出上限的最早层不应被伪装成已继承',
    );
    assert.equal(studio.getThread(leafId).title, `第${total}层会话`);
  } finally {
    monitor.dispose();
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
