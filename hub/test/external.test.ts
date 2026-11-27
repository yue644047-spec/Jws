import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.ts';
import { defaults, validateExternal } from '../src/config.ts';
import { OkxMonitor, describeRule, matchesRule, parseTicker } from '../src/external/okx.ts';
import type { ExternalConfig } from '../src/config.ts';

const initial = Date.parse('2026-11-22T10:00:00+08:00');

function ticker(last: number, open: number, ts = initial): unknown {
  return {
    code: '0',
    msg: '',
    data: [{
      instType: 'SPOT', instId: 'BTC-USDT', last: String(last), open24h: String(open),
      high24h: String(last * 1.02), low24h: String(open * 0.95), ts: String(ts), vol24h: '100'
    }]
  };
}

function fixture(overrides: Partial<ExternalConfig> = {}, start = initial) {
  const dir = mkdtempSync(join(tmpdir(), 'jws-okx-'));
  let now = start;
  const store = new Store(dir, () => now);
  const config: ExternalConfig = {
    ...defaults().external,
    symbols: ['BTC-USDT'],
    rules: [{ symbol: 'BTC-USDT', type: 'change24h', value: 5 }],
    notify: true,
    ...overrides
  };
  const notified: { title: string; text: string }[] = [];
  const items: string[] = [];
  const responses: unknown[] = [];
  const monitor = new OkxMonitor(dir, store, config, {
    notify: async message => { notified.push(message); },
    onItem: id => items.push(id),
    clock: () => now,
    quietHours: [23, 8],
    timeZone: 'Asia/Shanghai',
    fetchJson: async () => {
      const next = responses.shift();
      if (next instanceof Error) throw next;
      return next ?? ticker(100, 100);
    }
  });
  return {
    dir, store, config, monitor, responses, notified, items,
    setTime: (value: number) => { now = value; },
    clean: () => rmSync(dir, { recursive: true, force: true })
  };
}

test('解析 OKX 行情，字段异常时拒绝写入坏价格', () => {
  const quote = parseTicker(ticker(105, 100), 'BTC-USDT');
  assert.equal(quote.last, 105);
  assert.equal(quote.open24h, 100);
  assert.equal(quote.change24h, 5);
  assert.equal(quote.at, initial);
  assert.throws(() => parseTicker({ code: '500', msg: '系统错误' }, 'BTC-USDT'), /OKX 返回异常/);
  assert.throws(() => parseTicker({ code: '0', data: [] }, 'BTC-USDT'), /没有返回行情/);
  assert.throws(() => parseTicker({ code: '0', data: [{ last: 'x', open24h: '1' }] }, 'BTC-USDT'), /现价/);
  assert.throws(() => parseTicker({ code: '0', data: [{ last: '1', open24h: '0' }] }, 'BTC-USDT'), /开盘价/);
});

test('涨跌规则命中时写成来源，并更新采集状态', async () => {
  const f = fixture();
  try {
    f.responses.push(ticker(105, 100));
    await f.monitor.tick(initial);
    const status = f.monitor.status();
    assert.equal(status.ticks, 1);
    assert.equal(status.lastTickAt, initial);
    assert.equal(status.symbols[0].quote?.last, 105);
    assert.equal(status.lastError, '');
    assert.equal(f.items.length, 1);
    const list = f.store.list(10);
    assert.equal(list.total, 1);
    assert.equal(list.items[0].source, 'okx');
    assert.equal(list.items[0].device, 'desktop-okx');
    assert.match(list.items[0].title, /BTC 24 小时涨 5\.0%/);
    assert.match(list.items[0].text, /24 小时涨 5\.00%/);
    assert.equal(f.notified.length, 1);
    assert.match(f.notified[0].title, /^Jws · BTC/);
    const snapshot = join(f.dir, 'external', 'okx', 'snapshots', '2026-11-22.jsonl');
    assert.ok(existsSync(snapshot));
    assert.match(readFileSync(snapshot, 'utf8'), /"symbol":"BTC-USDT"/);
  } finally { f.clean(); }
});

test('触发后不重复，回落到阈值下方才重新布防，冷却期内不弹第二次', async () => {
  const f = fixture();
  try {
    f.responses.push(ticker(105, 100), ticker(106, 100), ticker(100, 100), ticker(108, 100));
    await f.monitor.tick(initial);
    f.setTime(initial + 60_000);
    await f.monitor.tick(initial + 60_000);
    assert.equal(f.items.length, 1, '同一次上涨不重复写来源');
    f.setTime(initial + 2 * 60_000);
    await f.monitor.tick(initial + 2 * 60_000);
    assert.equal(f.items.length, 1, '价格回落后不应立即触发');
    f.setTime(initial + 12 * 60_000);
    await f.monitor.tick(initial + 12 * 60_000);
    assert.equal(f.items.length, 2, '重新布防后可以再次触发');
    assert.equal(f.notified.length, 1, '一小时内最多弹一次系统提醒');
    const rules = f.monitor.status().rules;
    assert.equal(rules[0].armed, false);
    assert.equal(rules[0].lastTriggeredAt, initial + 12 * 60_000);
  } finally { f.clean(); }
});

test('静默时段写入来源但不弹系统提醒', async () => {
  const start = Date.parse('2026-11-22T23:30:00+08:00');
  const f = fixture({}, start);
  try {
    f.responses.push(ticker(105, 100));
    await f.monitor.tick(start);
    assert.equal(f.items.length, 1);
    assert.equal(f.notified.length, 0);
  } finally { f.clean(); }
});

test('接口失败只影响本轮，恢复后清空错误并继续采集', async () => {
  const f = fixture();
  try {
    f.responses.push(new Error('网络失败'));
    await f.monitor.tick(initial);
    const failed = f.monitor.status();
    assert.match(failed.lastError, /网络失败/);
    assert.equal(failed.symbols[0].quote, null);
    assert.equal(failed.ticks, 1);
    f.responses.push(ticker(101, 100));
    f.setTime(initial + 60_000);
    await f.monitor.tick(initial + 60_000);
    assert.equal(f.monitor.status().lastError, '');
    assert.equal(f.monitor.status().symbols[0].quote?.last, 101);
  } finally { f.clean(); }
});

test('重启后从状态文件恢复价格和规则布防，不重复触发', async () => {
  const f = fixture();
  try {
    f.responses.push(ticker(105, 100));
    await f.monitor.tick(initial);
    const reopened = new OkxMonitor(f.dir, f.store, f.config, {
      notify: async () => undefined,
      clock: () => initial + 1000,
      fetchJson: async () => ticker(106, 100)
    });
    const status = reopened.status();
    assert.equal(status.symbols[0].quote?.last, 105);
    assert.equal(status.ticks, 1);
    await reopened.tick(initial + 1000);
    assert.equal(f.store.list(10).total, 1, '已触发过的规则在重启后仍保持布防状态');
  } finally { f.clean(); }
});

test('配置校验拦住空标的、未知规则和不在清单里的交易对', () => {
  assert.throws(() => validateExternal({ ...defaults().external, symbols: [] }), /1–12/);
  assert.throws(() => validateExternal({ ...defaults().external, symbols: ['btc'] }), /无效交易对/);
  assert.throws(() => validateExternal({
    ...defaults().external,
    rules: [{ symbol: 'SOL-USDT', type: 'change24h', value: 5 }]
  }), /必须出现在/);
  assert.throws(() => validateExternal({
    ...defaults().external,
    rules: [{ symbol: 'BTC-USDT', type: 'oops', value: 5 }]
  }), /只能是/);
  assert.throws(() => validateExternal({ ...defaults().external, intervalMs: 1000 }), /intervalMs/);
  assert.equal(validateExternal(defaults().external).symbols.length, 3);
});

test('规则描述包含价格、涨跌和触发条件', () => {
  const quote = parseTicker(ticker(60041.4, 59216.3), 'BTC-USDT');
  const change = describeRule({ symbol: 'BTC-USDT', type: 'change24h', value: 5 }, quote);
  assert.match(change.text, /60,041.4 USDT/);
  assert.match(change.text, /24 小时高点 61,242/);
  const above = describeRule({ symbol: 'BTC-USDT', type: 'price-above', value: 60000 }, quote);
  assert.match(above.title, /到价/);
  assert.match(above.text, /高于关注价 60,000/);
  assert.equal(matchesRule({ symbol: 'BTC-USDT', type: 'price-above', value: 60000 }, quote), true);
  assert.equal(matchesRule({ symbol: 'BTC-USDT', type: 'price-below', value: 60000 }, quote), false);
});

test('关闭服务后，迟到的网络结果不会重建目录或写入新事件',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'jws-okx-stop-'));let release!:(value:unknown)=>void;
  const monitor=new OkxMonitor(dir,new Store(dir),{...defaults().external,symbols:['BTC-USDT']},{notify:async()=>{},fetchJson:()=>new Promise(resolve=>{release=resolve;})});
  const flight=monitor.tick(initial);monitor.stop();rmSync(dir,{recursive:true,force:true});
  release(ticker(110,100));await flight;assert.equal(existsSync(dir),false);
});
