import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { analyzeMessage } from '../src/signals.ts';
import { CodeClipboard } from '../src/clipboard.ts';
import { defaults } from '../src/config.ts';
import { createHub } from '../src/server.ts';
import type { Item } from '../src/store.ts';

const tick = () => new Promise<void>(resolve => setImmediate(resolve));
function codeItem(value: string, createdAt = Date.now()): Item {
  return { id: 'test', kind: 'notification', source: 'android', app: 'sms', device: 'test-device', title: '短信',
    text: '', url: null, image: null, createdAt, receivedAt: Date.now(), hash: '', status: 'new', merged: 1,
    ai: null, error: null, signals: { sensitive: true, verificationCode: { value, validUntil: createdAt + 300000 } } };
}

test('自动识别中文、英文和混合验证码，普通数字和取件码不误作验证码', () => {
  const now = Date.now();
  for (const [text, expected] of [
    ['【测试银行】验证码为123456，5分钟内有效，请勿泄露', '123456'],
    ['654321 为您的登录验证码', '654321'],
    ['Your security code is 834267', '834267'],
    ['验证码：A7B8C9', 'A7B8C9'],
    ['验证码：1234，1分钟内有效', '1234']
  ]) assert.equal(analyzeMessage(text, '', now).verificationCode?.value, expected);
  for (const text of ['订单号1234567890', '验证码5分钟有效，客服电话12345678', '验证码为2026-11-21', 'OTP ABCDEF']) {
    assert.equal(analyzeMessage(text, '', now).verificationCode, undefined, text);
  }
  const pickup = analyzeMessage('您的包裹已到，取件码3-2-5678。', '', now);
  assert.equal(pickup.pickupCode, '3-2-5678');
  assert.equal(pickup.verificationCode, undefined);
  const ambiguous = analyzeMessage('验证码111111，校验码222222', '', now);
  assert.equal(ambiguous.sensitive, true);
  assert.equal(ambiguous.verificationCode, undefined);
  assert.equal(analyzeMessage('验证码123456，1分钟有效', '', now).verificationCode?.validUntil, now + 60000);
});

test('剪贴板只接收新鲜且明确的验证码，排除过期、未来时间和重复值', async () => {
  const written: string[] = [];
  const clipboard = new CodeClipboard(true, async value => { written.push(value); });
  clipboard.offer(codeItem('111111', Date.now() - 600000));
  clipboard.offer(codeItem('222222', Date.now() + 600000));
  clipboard.offer({ ...codeItem('123123'), kind: 'text' });
  await tick();
  assert.deepEqual(written, []);
  clipboard.offer(codeItem('333333', Date.now() - 120000)); await tick();
  clipboard.offer(codeItem('444444', Date.now() - 60000)); await tick();
  clipboard.offer(codeItem('555555', Date.now() - 90000)); await tick();
  clipboard.offer(codeItem('444444')); await tick();
  assert.deepEqual(written, ['333333', '444444']);
  assert.ok(clipboard.status().lastCopiedAt > 0);
  assert.equal(JSON.stringify(clipboard.status()).includes('444444'), false);
  clipboard.stop();
});

test('剪贴板串行写入只保留等待中的最新事件，失败不会回滚归档', async () => {
  const written: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const now = Date.now();
  const clipboard = new CodeClipboard(true, async value => { written.push(value); if (written.length === 1) await gate; });
  clipboard.offer(codeItem('111111', now - 3000));
  clipboard.offer(codeItem('222222', now - 2000));
  clipboard.offer(codeItem('333333', now - 1000));
  release(); await tick();
  assert.deepEqual(written, ['111111', '333333']);
  const failing = new CodeClipboard(true, async () => { throw new Error('unavailable'); });
  failing.offer(codeItem('999999')); await tick();
  assert.match(failing.status().error, /已归档/);
  const disabled = new CodeClipboard(false, async () => { throw new Error('must not run'); });
  disabled.offer(codeItem('888888')); await tick();
  assert.equal(disabled.status().lastCopiedAt, 0);
  clipboard.stop(); failing.stop(); disabled.stop();
});

test('实际 HTTP：自动通知和短信入库、验证码无需模型即整理与触发剪贴板，重放不重复触发', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jws-auto-'));
  const token = 'test-only-auto-token-0123456789';
  const written: string[] = [];
  const cfg = { ...defaults(), dataDir: dir, port: 0, host: '127.0.0.1', token,
    enableAi: true, copyVerificationCodes: true, ollamaUrl: 'http://127.0.0.1:1' };
  let hub = createHub(cfg, { writeClipboard: async value => { written.push(value); } });
  async function listen() {
    hub.server.listen(0, '127.0.0.1'); await once(hub.server, 'listening');
    const address = hub.server.address(); assert.ok(address && typeof address !== 'string');
    return 'http://127.0.0.1:' + address.port;
  }
  const close = () => new Promise<void>((resolve, reject) => hub.server.close(error => error ? reject(error) : resolve()));
  let url = await listen();
  const payload = { kind: 'notification', source: 'android', app: 'sms', device: 'android-test', clientId: 'sms-stable-event',
    title: '短信 · 10690000', text: '【测试服务】验证码为123456，5分钟内有效', createdAt: Date.now() };
  const submit = (body: unknown) => fetch(url + '/api/items', { method: 'POST',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  try {
    const response = await submit(payload); assert.equal(response.status, 201);
    const ack = await response.json(); await tick();
    assert.equal(hub.store.get(ack.id)?.status, 'done');
    assert.equal(hub.store.get(ack.id)?.ai?.category, '凭证');
    assert.equal(hub.store.get(ack.id)?.signals?.verificationCode?.value, '123456');
    assert.deepEqual(written, ['123456']);
    assert.equal((await (await submit(payload)).json()).duplicate, true); await tick();
    assert.equal(written.length, 1);
    const archive = readdirSync(join(dir, 'items'), { recursive: true }).find(name => String(name).endsWith('.md'))!;
    assert.match(readFileSync(join(dir, 'items', String(archive)), 'utf8'), /sensitive: true/);
    assert.equal((await fetch(url + '/api/capture/status')).status, 401);
    const status = await (await fetch(url + '/api/capture/status', { headers: { authorization: 'Bearer ' + token } })).json();
    assert.ok(status.clipboard.lastCopiedAt > 0);
    assert.equal(JSON.stringify(status).includes('123456'), false);
    await close();
    hub = createHub(cfg, { writeClipboard: async value => { written.push(value); } });
    url = await listen();
    assert.equal(hub.store.get(ack.id)?.signals?.verificationCode?.value, '123456');
    assert.equal((await (await submit(payload)).json()).duplicate, true); await tick();
    assert.equal(written.length, 1, 'server restart must not re-copy a historical code');
    const old = await (await submit({ ...payload, clientId: 'old-sms', text: '验证码654321，1分钟有效', createdAt: Date.now() - 600000 })).json();
    await tick();
    assert.equal(hub.store.get(old.id)?.signals?.verificationCode?.value, '654321');
    assert.equal(written.length, 1, 'offline replay stores expired SMS without overwriting clipboard');
  } finally { await close(); rmSync(dir, { recursive: true, force: true }); }
});
