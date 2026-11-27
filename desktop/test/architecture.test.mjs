import test from 'node:test';
import assert from 'node:assert/strict';
import { LEVELS, gate, mayPush, normalizeLevel, plan, progress, route, triage } from '../core/architecture.mjs';

test('分级：日常事务落到简单任务', () => {
  const row = triage({ title: '提醒我明天交报告', prompt: '提醒我明天交报告，整理一下日程' });
  assert.equal(row.level, 'simple');
  assert.ok(row.reasons.some(reason => reason.text.includes('提醒')));
});

test('分级：代码仓库里的开发动作落到复杂任务', () => {
  const row = triage({ title: '修复登录', prompt: '修复登录接口的报错并补测试', gitProject: true });
  assert.equal(row.level, 'complex');
  assert.ok(row.score >= 2);
});

test('分级：重大信号加推送要求落到重大任务', () => {
  const row = triage({ title: '支付上线', prompt: '把支付接回去并上线，需要发布到生产环境', gitProject: true, push: true });
  assert.equal(row.level, 'major');
  assert.ok(row.reasons.some(reason => reason.text.includes('上线')));
});

test('分级：显式指定时不再打分', () => {
  const row = triage({ level: '简单', prompt: '重构整个支付系统' });
  assert.equal(row.level, 'simple');
  assert.equal(row.score, 0);
});

test('分级：中文和英文都认', () => {
  assert.equal(normalizeLevel('重大'), 'major');
  assert.equal(normalizeLevel('COMPLEX'), 'complex');
  assert.equal(normalizeLevel('随便'), undefined);
});

test('链路：三个级别各自对应一套角色', () => {
  assert.deepEqual(route('simple').reviewers, []);
  assert.deepEqual(route('complex').reviewers, ['codex']);
  assert.deepEqual(route('major').reviewers, ['codex', 'antigravity']);
  assert.equal(route('complex').dispatch, 'antigravity');
  assert.equal(route('simple').workflow, 'dsh');
  assert.equal(route('complex').workflow, 'managed');
});

test('链路：简单任务没有闸门和推送', () => {
  const chain = plan('simple');
  assert.equal(chain.stages.length, 4);
  assert.ok(chain.stages.every(stage => stage.id !== 'gate'));
  assert.equal(mayPush('simple', true), false);
  assert.equal(mayPush('complex', true), true);
});

test('链路：复杂任务由 Codex 验收，重大任务两道都接上', () => {
  const complex = plan('complex');
  const major = plan('major');
  assert.deepEqual(complex.stages.filter(stage => stage.id.startsWith('review:')).map(stage => stage.id), ['review:codex']);
  assert.deepEqual(major.stages.filter(stage => stage.id.startsWith('review:')).map(stage => stage.id), ['review:codex', 'review:antigravity']);
  assert.equal(major.stages.at(-1).id, 'push');
});

test('链路：本机只有一方命令时，派工和验收都落到它身上', () => {
  const onlyAntigravity = plan('major', { codex: false, antigravity: true });
  assert.equal(onlyAntigravity.dispatchActor, 'antigravity');
  assert.deepEqual(onlyAntigravity.reviewers, ['antigravity']);
  const onlyCodex = plan('complex', { codex: true, antigravity: false });
  assert.equal(onlyCodex.dispatchActor, 'codex');
  assert.deepEqual(onlyCodex.reviewers, ['codex']);
});

test('进度：按桥接任务状态推导每一步', () => {
  const stages = state => progress('complex', { state }).stages.map(stage => stage.status);
  assert.deepEqual(stages('queued'), ['pending', 'active', 'pending', 'pending', 'pending']);
  assert.deepEqual(stages('awaiting_review'), ['done', 'done', 'active', 'pending', 'pending']);
  assert.deepEqual(progress('major', { state: 'reviewing', reviews: [{ reviewer: 'codex', verdict: 'pass' }] }).stages.map(stage => stage.status),
    ['done', 'done', 'done', 'active', 'pending', 'pending']);
  assert.deepEqual(progress('major', { state: 'reviewing', reviews: [] }).stages.map(stage => stage.status),
    ['done', 'done', 'active', 'active', 'pending', 'pending']);
  assert.deepEqual(progress('major', { state: 'reviewing', reviews: [{ reviewer: 'codex', verdict: 'pass' }, { reviewer: 'antigravity', verdict: 'pass' }] }).stages.map(stage => stage.status),
    ['done', 'done', 'done', 'done', 'active', 'pending']);
  assert.deepEqual(stages('approved'), ['done', 'done', 'done', 'done', 'active']);
  assert.deepEqual(stages('pushed'), ['done', 'done', 'done', 'done', 'done']);
  assert.deepEqual(stages('changes_requested'), ['done', 'done', 'failed', 'failed', 'pending']);
});

test('进度：简单任务按运行状态推导', () => {
  const status = state => progress('simple', { state }).stages.map(stage => stage.status);
  assert.deepEqual(status('running'), ['active', 'pending', 'pending', 'pending']);
  assert.deepEqual(status('completed'), ['done', 'done', 'done', 'done']);
  assert.deepEqual(status('failed'), ['failed', 'pending', 'pending', 'pending']);
});

test('闸门：复杂任务要 Codex 通过', () => {
  assert.equal(gate('complex', []).verdict, 'waiting');
  assert.equal(gate('complex', [{ reviewer: 'codex', verdict: 'pass' }]).pass, true);
  assert.equal(gate('complex', [{ reviewer: 'antigravity', verdict: 'pass' }]).pass, false);
});

test('闸门：重大任务两人都通过才算过', () => {
  const one = gate('major', [{ reviewer: 'codex', verdict: 'pass' }]);
  assert.equal(one.pass, false);
  assert.deepEqual(one.waiting, ['antigravity']);
  const both = gate('major', [{ reviewer: 'codex', verdict: 'pass' }, { reviewer: 'antigravity', verdict: 'pass' }]);
  assert.equal(both.pass, true);
  const rejected = gate('major', [{ reviewer: 'codex', verdict: 'pass' }, { reviewer: 'antigravity', verdict: 'needs_changes' }]);
  assert.equal(rejected.pass, false);
  assert.deepEqual(rejected.failed, ['antigravity']);
});

test('闸门：简单任务直接放行', () => {
  assert.equal(gate('simple', []).pass, true);
  assert.equal(LEVELS.length, 3);
});
