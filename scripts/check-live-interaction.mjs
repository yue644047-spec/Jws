import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { LiveInteractionService } from '../workbench/server/live-interaction.ts';
import { resolveStudioConfig } from '../workbench/server/config.ts';
import { createPipelineRunners } from '../workbench/server/runners.ts';
const root = resolve(import.meta.dirname, '..');
const outputDir = join(root, 'artifacts/live-interaction/validation');
mkdirSync(outputDir, { recursive: true });
const runners = createPipelineRunners(resolveStudioConfig());
const useModel = process.argv.includes('--model');
const service = new LiveInteractionService(outputDir, {
  cwd: root,
  context: () => ({ projectName: '本机链路验证', topic: '验证弹幕 OCR 与 AI 回答', status: 'running', stages: [{ title: '识别链路验证', status: 'running' }] }),
  model: request => useModel ? runners.runDeepSeek(request) : Promise.reject(new Error('未启用模型验证')),
});
try {
  service.configure({ enabled: true });
  await service.probeOcr();
  const image = readFileSync(join(root, 'artifacts/live-interaction/ocr-calibration.png')).toString('base64');
  const first = await service.recognize(image);
  assert.equal(first.messages.length, 2, '两条中文弹幕应完整识别，系统消息应过滤');
  const second = await service.recognize(image);
  assert.equal(second.messages.length, 2);
  assert.equal(second.messages[0].repeats, 1, '重复画面不能重复入队');
  const question = second.messages.find(message => message.kind === 'question');
  assert.ok(question);
  let model = '未运行';
  if (useModel) {
    const state = await service.generate(question.id);
    const draft = state.messages.find(message => message.id === question.id);
    assert.equal(draft.status, 'draft', state.lastError ?? '模型未生成有效回答');
    service.publish(question.id, draft.answer);
    assert.ok(service.audience().publication);
    model = '通过';
  }
  const report = { checkedAt: new Date().toISOString(), ocr: '通过', ocrDurationMs: first.ocrDurationMs, messages: second.messages.map(message => ({ nickname: message.nickname, text: message.text, kind: message.kind })), duplicateFrame: '通过', model, publication: service.audience().publication };
  writeFileSync(join(outputDir, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
} finally { service.dispose(); await runners.dispose(); }
