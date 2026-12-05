import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { KnowledgeBrainService } from '../src/brain/service.ts';
import { handleUnifiedCommand } from '../src/command/router.ts';
import { AssistantService } from '../src/assistant/service.ts';
import { Store } from '../src/store.ts';
import { WorkService } from '../src/runtime/service.ts';
import { loadConfig } from '../src/config.ts';

test('handleUnifiedCommand routes voice/hotkey commands to brain recall, ops tasks, or multi-domain studio pipeline', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jws-cmd-'));
  const cfg = loadConfig(join(dir, 'config.json'));
  cfg.dataDir = dir;
  const store = new Store(dir);
  const assistant = new AssistantService(store, { timeZone: 'Asia/Shanghai', quietHours: [23, 7], dailyReminderLimit: 20, defaultReminderHour: 9 });
  const work = new WorkService(store, assistant, cfg);
  const brain = new KnowledgeBrainService({ dataDir: dir });

  try {
    await brain.init();
    await brain.remember({
      scopeType: 'global',
      kind: 'lesson',
      title: 'Antigravity CLI 路径排查教训',
      content: '不要误匹配 Electron 桌面版目录，应优先使用 artifacts/antigravity-cli 下的 CLI。',
      tags: ['cli'],
    });

    const recallRes = await handleUnifiedCommand(
      { device: 'desktop', modality: 'hotkey', text: '查一下 Antigravity CLI 路径教训' },
      { brain, assistant, work },
    );
    assert.equal(recallRes.intent, 'recall');
    assert.match(recallRes.summary, /召回/);

    const opsRes = await handleUnifiedCommand(
      { device: 'android', modality: 'voice', text: '提醒我明早十点给王总发项目进度' },
      { brain, assistant, work },
    );
    assert.equal(opsRes.intent, 'ops_task');
    assert.ok(typeof opsRes.data.taskId === 'string');

    const studioRes = await handleUnifiedCommand(
      { device: 'desktop', modality: 'voice', text: '帮我把方案写成 Word 文档，同时修复登录接口 bug 并提醒我验收', activeContext: { projectId: 'Jws' } },
      { brain, assistant, work },
    );
    assert.equal(studioRes.intent, 'studio_pipeline');
    assert.deepEqual(studioRes.domains, ['docs', 'code', 'ops']);
    assert.equal(studioRes.data.isComposite, true);
  } finally {
    await work.dispose();
    await brain.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('unified command resolves relative dates from the source time with correct precision and idempotent retries', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jws-cmd-time-'));
  const cfg = loadConfig(join(dir, 'config.json'));
  cfg.dataDir = dir;
  const store = new Store(dir);
  // 北京时间 2026-12-01 12:00；可变时钟同时注入 AssistantService，避免内部 now 依赖真实系统时间。
  const anchor = Date.UTC(2026, 11, 1, 4, 0, 0);
  let now = anchor;
  const clock = () => now;
  const assistant = new AssistantService(store, { timeZone: 'Asia/Shanghai', quietHours: [23, 7], dailyReminderLimit: 20, defaultReminderHour: 9 }, clock);
  const work = new WorkService(store, assistant, cfg);
  const brain = new KnowledgeBrainService({ dataDir: dir });
  const deps = { brain, assistant, work, clock };

  try {
    await brain.init();

    const morning = await handleUnifiedCommand(
      { device: 'desktop', modality: 'voice', text: '提醒我明早十点给王总发项目进度' }, deps,
    );
    assert.equal(morning.intent, 'ops_task');
    const morningTask = assistant.list().find(task => task.id === morning.data.taskId);
    assert.ok(morningTask, '明早十点应创建事项');
    // 期望北京时间次日 10:00，而不是次日 12:00
    assert.equal(new Date(morningTask.dueAt).toISOString(), '2026-12-02T02:00:00.000Z');

    const vague = await handleUnifiedCommand(
      { device: 'desktop', modality: 'voice', text: '提醒我明天三点去取快递' }, deps,
    );
    assert.equal(vague.intent, 'ops_task');
    assert.equal(vague.data.needsConfirmation, true);
    assert.equal(vague.data.taskId, undefined);

    const dayOnly = await handleUnifiedCommand(
      { device: 'desktop', modality: 'voice', text: '提醒我明天去银行' }, deps,
    );
    assert.equal(dayOnly.intent, 'ops_task');
    const dayTask = assistant.list().find(task => task.id === dayOnly.data.taskId);
    assert.ok(dayTask, '仅日期应创建事项');
    // 仅日期保持日期精度：当天 23:59，提醒时刻取默认提醒小时（9:00）
    assert.equal(new Date(dayTask.dueAt).toISOString(), '2026-12-02T15:59:00.000Z');
    assert.equal(dayTask.duePrecision, 'day', '仅日期事项必须保留日期精度');
    assert.equal(new Date(dayTask.remindAt as number).toISOString(), '2026-12-02T01:00:00.000Z');

    const retryA = await handleUnifiedCommand(
      { clientId: 'cmd-retry-1', device: 'android', modality: 'voice', text: '提醒我明早十点给王总发项目进度' }, deps,
    );
    const retryB = await handleUnifiedCommand(
      { clientId: 'cmd-retry-1', device: 'android', modality: 'voice', text: '提醒我明早十点给王总发项目进度' }, deps,
    );
    assert.equal(retryA.data.taskId, retryB.data.taskId, '同一指令重试必须命中同一事项');
    const retried = assistant.list().filter(task => task.id === retryA.data.taskId);
    assert.equal(retried.length, 1);
    assert.equal(new Date(retried[0].dueAt).toISOString(), '2026-12-02T02:00:00.000Z');

    // 跨天重试：时钟推进到次日后，同一 clientId 的同一指令必须命中原事项，
    // 且不得按新时钟重新计算相对日期。
    now = anchor + 86400000;
    const retryNextDay = await handleUnifiedCommand(
      { clientId: 'cmd-retry-1', device: 'android', modality: 'voice', text: '提醒我明早十点给王总发项目进度' }, deps,
    );
    assert.equal(retryNextDay.data.taskId, retryA.data.taskId, '跨天重试必须命中同一事项');
    const afterRetry = assistant.list().filter(task => task.id === retryA.data.taskId);
    assert.equal(afterRetry.length, 1, '跨天重试不得重复创建事项');
    assert.equal(new Date(afterRetry[0].dueAt).toISOString(), '2026-12-02T02:00:00.000Z', '跨天重试不得重新计算相对日期');

    // 独立文案的跨天重试：全新 clientId，首次创建后推进一天重试，必须命中原事项。
    now = anchor;
    const freshA = await handleUnifiedCommand(
      { clientId: 'cmd-retry-2', device: 'android', modality: 'voice', text: '提醒我明早九点给李总回电话' }, deps,
    );
    const freshTask = assistant.list().find(task => task.id === freshA.data.taskId);
    assert.ok(freshTask, '独立文案应创建事项');
    assert.equal(new Date(freshTask.dueAt).toISOString(), '2026-12-02T01:00:00.000Z');
    now = anchor + 86400000;
    const freshB = await handleUnifiedCommand(
      { clientId: 'cmd-retry-2', device: 'android', modality: 'voice', text: '提醒我明早九点给李总回电话' }, deps,
    );
    assert.equal(freshB.data.taskId, freshA.data.taskId, '独立文案跨天重试必须命中同一事项');
    assert.equal(assistant.list().filter(task => task.id === freshA.data.taskId).length, 1, '独立文案跨天重试不得重复创建');
    assert.equal(new Date(assistant.list().find(task => task.id === freshA.data.taskId)!.dueAt).toISOString(),
      '2026-12-02T01:00:00.000Z', '独立文案跨天重试不得重新计算相对日期');
  } finally {
    await work.dispose();
    await brain.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});
