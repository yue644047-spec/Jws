import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { atomicWrite } from '../src/atomic.ts';
import { Store } from '../src/store.ts';
import { Outbox, QueueRecord, PushResult } from '../../mobile/entry/src/main/ets/core/Outbox.ts';
import type { QueueStorage, PushTransport } from '../../mobile/entry/src/main/ets/core/Outbox.ts';

class DiskQueue implements QueueStorage {
  dir: string;
  constructor(dir: string) { this.dir = dir; }
  list(): QueueRecord[] { return readdirSync(this.dir).filter(x => x.endsWith('.json')).map(x => JSON.parse(readFileSync(join(this.dir, x), 'utf8'))); }
  save(row: QueueRecord): void { atomicWrite(join(this.dir, row.clientId + '.json'), JSON.stringify(row)); }
  acknowledge(row: QueueRecord): void { rmSync(join(this.dir, row.clientId + '.json')); }
}
function record(): QueueRecord {
  const r = new QueueRecord();
  r.clientId = 'phone-event-1'; r.device = 'harmony-device'; r.text = '先存在手机'; r.createdAt = 1794960000000;
  return r;
}
function reply(row: QueueRecord): PushResult {
  const r = new PushResult();
  r.accepted = true; r.id = 'server-item'; r.clientId = row.clientId; r.device = row.device;
  return r;
}
test('真实手机队列逻辑：离线、重启、确认丢失、重复上报后只落一份归档', async () => {
  const queueDir = mkdtempSync(join(tmpdir(), 'jws-phone-'));
  const serverDir = mkdtempSync(join(tmpdir(), 'jws-server-'));
  try {
    let disk = new DiskQueue(queueDir);
    disk.save(record());
    let mode = 'offline';
    let store = new Store(serverDir);
    let sentIds: string[] = [];
    const transport: PushTransport = { async send(row) {
      sentIds.push(row.clientId);
      if (mode === 'offline') throw new Error('offline');
      const saved = store.receive({ kind: 'text', source: row.source, device: row.device, clientId: row.clientId,
        text: row.text, createdAt: row.createdAt });
      if (mode === 'lost-ack') throw new Error('response lost');
      const r = reply(row); r.id = saved.ack.id; return r;
    } };
    let outbox = new Outbox(disk, transport);
    assert.equal((await outbox.flush(1000)).remaining, 1);
    assert.equal(disk.list()[0].attempts, 1);
    assert.equal((await outbox.flush(1001)).sent, 0);
    assert.equal(sentIds.length, 1);
    disk = new DiskQueue(queueDir); // 手机进程重启，读取实际磁盘数据。
    outbox = new Outbox(disk, transport);
    mode = 'lost-ack';
    outbox.retryNow();
    await outbox.flush(10000);
    assert.equal(store.stats().total, 1);
    assert.equal(disk.list().length, 1);
    store = new Store(serverDir); // 电脑同时重启。
    mode = 'online';
    outbox.retryNow();
    assert.equal((await outbox.flush(20000)).sent, 1);
    assert.equal(disk.list().length, 0);
    assert.equal(store.stats().total, 1);
    assert.equal(store.list().items[0].merged, 1);
    assert.deepEqual([...new Set(sentIds)], ['phone-event-1']);
  } finally { rmSync(queueDir, { recursive: true, force: true }); rmSync(serverDir, { recursive: true, force: true }); }
});

test('拒绝不匹配的接收确认，修正配置后可以手动重试', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jws-phone-'));
  try {
    const disk = new DiskQueue(dir); disk.save(record());
    let mismatch = true;
    const outbox = new Outbox(disk, { async send(row) { const r = reply(row); if (mismatch) r.device = 'other-phone'; return r; } });
    const result = await outbox.flush(1000);
    assert.equal(result.blocked, 1);
    assert.equal(disk.list().length, 1);
    mismatch = false;
    assert.equal((await outbox.flush(1000000)).sent, 0);
    outbox.retryNow();
    assert.equal((await outbox.flush(1000001)).sent, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('重叠的同步请求不重复发送', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jws-phone-'));
  try {
    const disk = new DiskQueue(dir); disk.save(record());
    let count = 0;
    const outbox = new Outbox(disk, { async send(row) { count++; await new Promise(resolve => setTimeout(resolve, 20)); return reply(row); } });
    await Promise.all([outbox.flush(), outbox.flush(), outbox.flush()]);
    assert.equal(count, 1);
    assert.equal(disk.list().length, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
