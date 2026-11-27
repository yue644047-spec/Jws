import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { request } from 'node:http';
import { randomBytes } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import { defaults } from '../src/config.ts';
import { createHub } from '../src/server.ts';
import { Store } from '../src/store.ts';

const token = 'test-only-token-0123456789';
const event = { kind: 'text', text: '手机采集，主动上报', source: 'harmonyos', device: 'phone-1', clientId: 'event-001', createdAt: 1794960000000 };
async function start(dataDir: string, ai = false) {
  const cfg = { ...defaults(), host: '127.0.0.1', port: 0, dataDir, token, enableAi: ai, copyVerificationCodes: false, ollamaUrl: 'http://127.0.0.1:1' };
  const hub = createHub(cfg);
  hub.server.listen(0, '127.0.0.1');
  await once(hub.server, 'listening');
  const address = hub.server.address();
  assert.ok(address && typeof address !== 'string');
  return { ...hub, url: 'http://127.0.0.1:' + address.port,
    close: () => new Promise<void>((resolve, reject) => hub.server.close(error => error ? reject(error) : resolve())) };
}
async function post(url: string, payload: unknown, key = token) {
  return fetch(url + '/api/items', { method: 'POST', headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' }, body: JSON.stringify(payload) });
}
function scratch() { return mkdtempSync(join(tmpdir(), 'jws-test-')); }

test('鸿蒙和安卓共用接收端，各自的设备标识与重试确认跨重启保持独立', async () => {
  const dir = scratch();
  let hub = await start(dir);
  const events = ['harmonyos', 'android'].map(source => ({ ...event, source,
    device: source + '-phone', clientId: 'same-local-id', text: source + ' 本机采集' }));
  try {
    const ids: string[] = [];
    for (const payload of events) {
      const response = await post(hub.url, payload);
      assert.equal(response.status, 201);
      const ack = await response.json();
      assert.equal(ack.device, payload.device);
      assert.equal(ack.clientId, payload.clientId);
      assert.equal(hub.store.get(ack.id)?.source, payload.source);
      ids.push(ack.id);
    }
    assert.notEqual(ids[0], ids[1]);
    await hub.close();
    hub = await start(dir);
    for (const [index, payload] of events.entries()) {
      const ack = await (await post(hub.url, payload)).json();
      assert.equal(ack.id, ids[index]);
      assert.equal(ack.duplicate, true);
      assert.equal(ack.merged, 1);
    }
    assert.equal(hub.store.stats().total, 2);
  } finally { await hub.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('接收需要密钥，确认在归档落盘后返回，重放跨重启幂等', async () => {
  const dir = scratch();
  let hub = await start(dir);
  try {
    assert.equal((await post(hub.url, event, 'wrong')).status, 401);
    assert.equal(hub.store.stats().total, 0);
    const response = await post(hub.url, event);
    assert.equal(response.status, 201);
    const ack = await response.json();
    assert.equal(ack.accepted, true);
    assert.equal(ack.clientId, event.clientId);
    assert.equal(ack.device, event.device);
    const notes = readdirSync(join(dir, 'items'), { recursive: true }).filter(x => String(x).endsWith('.md'));
    assert.equal(notes.length, 1);
    assert.match(readFileSync(join(dir, 'items', String(notes[0])), 'utf8'), /jws-record-v1:/);
    await hub.close();
    // 即使派生索引丢失，丢失确认的手机重发也不会新增或增加 merged。
    rmSync(join(dir, 'state', 'items.json'));
    hub = await start(dir);
    const replay = await (await post(hub.url, event)).json();
    assert.equal(replay.id, ack.id);
    assert.equal(replay.duplicate, true);
    assert.equal(replay.merged, 1);
    const fresh = await (await post(hub.url, { ...event, clientId: 'event-002' })).json();
    assert.equal(fresh.id, ack.id);
    assert.equal(fresh.merged, 2);
    await post(hub.url, { ...event, clientId: 'event-002' });
    assert.equal(hub.store.get(ack.id)?.merged, 2);
    assert.equal((await post(hub.url, { ...event, text: '被更换的内容' })).status, 409);
    assert.equal(hub.store.stats().total, 1);
    const list = await (await fetch(hub.url + '/api/items?q=' + encodeURIComponent('手机采集'), { headers: { authorization: 'Bearer ' + token } })).json();
    assert.equal(list.total, 1);
    assert.equal(list.items[0].receipts, undefined);
  } finally { await hub.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('内容校验拒绝空条目、非法时间和无设备的提交标识，客户端不能注入状态', async () => {
  const dir = scratch(), hub = await start(dir);
  try {
    for (const payload of [{ text: '' }, { ...event, createdAt: 'yesterday' }, { ...event, device: '' },
      { kind: 'image', image: 'not-an-image' }, { ...event, text: 123 }, { ...event, kind: 'unknown' }]) {
      assert.equal((await post(hub.url, payload)).status, 400);
    }
    assert.equal(hub.store.stats().total, 0);
    const ack = await (await post(hub.url, { ...event, id: 'attacker-id', status: 'done', receipts: [] })).json();
    assert.notEqual(ack.id, 'attacker-id');
    assert.equal(ack.status, 'new');
    const tooLarge = await post(hub.url, { ...event, extra: 'x'.repeat(21 * 1024 * 1024) });
    assert.equal(tooLarge.status, 413);
    assert.equal(hub.store.stats().total, 1);
  } finally { await hub.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('不同图片不因空文本被错误合并，原图读取需要授权', async () => {
  const dir = scratch(), hub = await start(dir);
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==';
  const png2 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4////fwAJ+wP9KobjigAAAABJRU5ErkJggg==';
  try {
    const first = await (await post(hub.url, { ...event, kind: 'image', text: '', image: png })).json();
    const second = await (await post(hub.url, { ...event, clientId: 'image-2', kind: 'image', text: '', image: png2 })).json();
    assert.notEqual(first.id, second.id);
    const item = hub.store.get(first.id)!;
    assert.ok(item.image);
    const path = hub.url + '/api/' + item.image;
    assert.equal((await fetch(path)).status, 401);
    const response = await fetch(path, { headers: { authorization: 'Bearer ' + token } });
    assert.equal(response.status, 200);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), Buffer.from(png, 'base64'));
    assert.equal(hub.store.raw('..\\config.json'), undefined);
  } finally { await hub.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('AI 不可用不影响接收确认和原文保存', async () => {
  const dir = scratch(), hub = await start(dir, true);
  try {
    const res = await post(hub.url, event);
    assert.equal(res.status, 201);
    const ack = await res.json();
    for (let i = 0; i < 50 && hub.store.get(ack.id)?.status !== 'failed'; i++) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    const item = hub.store.get(ack.id)!;
    assert.equal(item.status, 'failed');
    assert.equal(item.text, event.text);
    assert.ok(item.ai);
    const recovered = new Store(dir);
    assert.equal(recovered.get(ack.id)?.text, event.text);
  } finally { await hub.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('分块请求超过限制返回 413，不留下半条数据', async () => {
  const dir = scratch(), hub = await start(dir);
  try {
    const status = await new Promise<number>((resolve, reject) => {
      const req = request(hub.url + '/api/items', { method: 'POST', headers: {
        authorization: 'Bearer ' + token, 'content-type': 'application/json'
      } }, response => {
        response.resume();
        response.on('end', () => resolve(response.statusCode!));
      });
      req.on('error', reject);
      req.write('{"text":"');
      for (let i = 0; i < 21; i++) req.write(Buffer.alloc(1024 * 1024, 120));
      req.end('"}');
    });
    assert.equal(status, 413);
    assert.equal(hub.store.stats().total, 0);
  } finally { await hub.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('真实的大尺寸 PNG 可以上报，base64 校验不会溢出正则栈', async () => {
  const dir = scratch(), hub = await start(dir);
  function chunk(type: string, data: Buffer): Buffer {
    const body = Buffer.concat([Buffer.from(type), data]);
    let crc = 0xffffffff;
    for (const byte of body) {
      crc ^= byte;
      for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
    }
    const length = Buffer.alloc(4), checksum = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    checksum.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
    return Buffer.concat([length, body, checksum]);
  }
  try {
    const width = 512, height = 512;
    const header = Buffer.alloc(13);
    header.writeUInt32BE(width, 0); header.writeUInt32BE(height, 4); header[8] = 8; header[9] = 2;
    const rows = randomBytes((1 + width * 3) * height);
    for (let y = 0; y < height; y++) rows[y * (1 + width * 3)] = 0;
    const png = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
      chunk('IHDR', header), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
    assert.ok(png.length > 500000);
    const response = await post(hub.url, { ...event, kind: 'image', text: '', image: png.toString('base64') });
    assert.equal(response.status, 201);
    const ack = await response.json();
    assert.deepEqual(hub.store.raw(hub.store.get(ack.id)!.image!.slice(4)), png);
  } finally { await hub.close(); rmSync(dir, { recursive: true, force: true }); }
});
