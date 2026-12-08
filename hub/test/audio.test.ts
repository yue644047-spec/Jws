import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { once } from 'node:events';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { defaults } from '../src/config.ts';
import { createHub } from '../src/server.ts';
import { detectTianxuanWake } from '../src/audio/service.ts';

const execFileAsync = promisify(execFile);
const token = 'audio-test-token-0123456789abcdef';
const fixedNow = Date.parse('2026-12-06T10:00:00+08:00');

function config(dataDir: string) {
  return {
    ...defaults(),
    dataDir,
    host: '127.0.0.1',
    port: 0,
    dashboardPort: 0,
    token,
    enableAi: false,
    copyVerificationCodes: false,
    desktopReminders: false,
    external: { ...defaults().external, enabled: false },
  };
}

async function listen(hub: ReturnType<typeof createHub>): Promise<string> {
  hub.server.listen(0, '127.0.0.1');
  await once(hub.server, 'listening');
  const address = hub.server.address();
  assert.ok(address && typeof address !== 'string');
  return 'http://127.0.0.1:' + address.port;
}

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

test('detectTianxuanWake 识别天璇唤醒词并剥离指令正文', () => {
  assert.equal(detectTianxuanWake('天璇，明天上午10点提醒我开会'), '明天上午10点提醒我开会');
  assert.equal(detectTianxuanWake('你好，天璇：帮我查一下最近的会议记录'), '帮我查一下最近的会议记录');
  assert.equal(detectTianxuanWake('天璇'), null);
  assert.equal(detectTianxuanWake('今天下午去买菜'), null);
});

test('音频接口要求鉴权并支持会话幂等创建', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'jws-audio-auth-'));
  const hub = createHub(config(dir), { startScheduler: false, clock: () => fixedNow });
  t.after(async () => { await hub.dispose(); rmSync(dir, { recursive: true, force: true }); });
  const url = await listen(hub);

  const unauth = await fetch(url + '/api/audio/sessions');
  assert.equal(unauth.status, 401);

  const payload = {
    device: 'pi-zero-2w',
    clientSessionId: 'call-20261206-001',
    source: 'pi-hfp',
    mode: 'call',
    codec: 'pcm16',
    sampleRate: 16000,
    channels: 2,
    title: '客户电话沟通',
  };
  const first = await fetch(url + '/api/audio/sessions', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  assert.equal(first.status, 201);
  const firstBody = await first.json();
  assert.equal(firstBody.created, true);

  const second = await fetch(url + '/api/audio/sessions', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  assert.equal(second.status, 200);
  const secondBody = await second.json();
  assert.equal(secondBody.created, false);
  assert.equal(secondBody.session.id, firstBody.session.id);
});

test('流式二进制与JSON分片上传、乱序补传检测、WAV合成及重启恢复', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'jws-audio-stream-'));
  let hub = createHub(config(dir), { startScheduler: false, clock: () => fixedNow });
  t.after(async () => { await hub.dispose(); rmSync(dir, { recursive: true, force: true }); });
  let url = await listen(hub);

  const startRes = await fetch(url + '/api/audio/sessions', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify({
      device: 'esp32-pendant-01',
      clientSessionId: 'rec-001',
      source: 'esp32',
      mode: 'meeting',
      codec: 'pcm16',
      sampleRate: 16000,
      channels: 1,
    }),
  });
  assert.equal(startRes.status, 201);
  const { session } = await startRes.json();

  const chunk0 = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]);
  const chunk1 = Buffer.from([9, 10, 11, 12, 13, 14, 15, 16]);

  // 先上传 seq=1（模拟网络乱序，使用 JSON base64）
  const up1 = await fetch(`${url}/api/audio/sessions/${session.id}/chunks`, {
    method: 'POST',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify({
      seq: 1,
      dataBase64: chunk1.toString('base64'),
      sha256: sha256(chunk1),
      durationMs: 1000,
    }),
  });
  assert.equal(up1.status, 201);
  const ack1 = await up1.json();
  assert.equal(ack1.ackSeq, -1); // seq 0 尚未到达

  // 缺失 seq 0 时尝试 finish，应返回 409 并列出 missingSeqs: [0]
  const earlyFinish = await fetch(`${url}/api/audio/sessions/${session.id}/finish`, {
    method: 'POST',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify({ totalChunks: 2 }),
  });
  assert.equal(earlyFinish.status, 409);
  const earlyErr = await earlyFinish.json();
  assert.deepEqual(earlyErr.missingSeqs, [0]);

  // 补传 seq=0（使用原生二进制 octet-stream）
  const up0 = await fetch(`${url}/api/audio/sessions/${session.id}/chunks`, {
    method: 'POST',
    headers: {
      authorization: 'Bearer ' + token,
      'content-type': 'application/octet-stream',
      'x-jws-seq': '0',
      'x-jws-sha256': sha256(chunk0),
      'x-jws-duration-ms': '1000',
    },
    body: chunk0,
  });
  assert.equal(up0.status, 201);
  const ack0 = await up0.json();
  assert.equal(ack0.ackSeq, 1);

  // 同内容重传幂等返回 200
  const dup0 = await fetch(`${url}/api/audio/sessions/${session.id}/chunks`, {
    method: 'POST',
    headers: {
      authorization: 'Bearer ' + token,
      'content-type': 'application/octet-stream',
      'x-jws-seq': '0',
      'x-jws-sha256': sha256(chunk0),
    },
    body: chunk0,
  });
  assert.equal(dup0.status, 200);
  assert.equal((await dup0.json()).duplicate, true);

  // 同 seq 不同内容触发 409 冲突
  const conflict0 = await fetch(`${url}/api/audio/sessions/${session.id}/chunks`, {
    method: 'POST',
    headers: {
      authorization: 'Bearer ' + token,
      'content-type': 'application/octet-stream',
      'x-jws-seq': '0',
    },
    body: Buffer.from([99, 99, 99, 99]),
  });
  assert.equal(conflict0.status, 409);

  // 删除派生索引 sessions.json 并重启 Hub，验证从 meta.json 无损恢复
  await hub.dispose();
  rmSync(join(dir, 'audio', 'sessions.json'), { force: true });
  hub = createHub(config(dir), { startScheduler: false, clock: () => fixedNow });
  url = await listen(hub);

  const recoveredRes = await fetch(`${url}/api/audio/sessions/${session.id}`, {
    headers: { authorization: 'Bearer ' + token },
  });
  assert.equal(recoveredRes.status, 200);
  const recovered = await recoveredRes.json();
  assert.equal(recovered.ackSeq, 1);
  assert.equal(recovered.totalBytes, chunk0.length + chunk1.length);

  // 完成会话并自动组装 WAV
  const finishRes = await fetch(`${url}/api/audio/sessions/${session.id}/finish`, {
    method: 'POST',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify({ totalChunks: 2 }),
  });
  assert.equal(finishRes.status, 200);
  const finished = await finishRes.json();
  assert.equal(finished.status, 'transcribing');
  assert.equal(finished.mergedFile, 'full.wav');

  // 下载 WAV 文件并校验 RIFF 头与按序拼接的 PCM 数据
  const wavRes = await fetch(`${url}/api/audio/sessions/${session.id}/file`, {
    headers: { authorization: 'Bearer ' + token },
  });
  assert.equal(wavRes.status, 200);
  assert.equal(wavRes.headers.get('content-type'), 'audio/wav');
  const wav = Buffer.from(await wavRes.arrayBuffer());
  assert.equal(wav.subarray(0, 4).toString('ascii'), 'RIFF');
  assert.equal(wav.subarray(8, 12).toString('ascii'), 'WAVE');
  assert.equal(wav.length, 44 + chunk0.length + chunk1.length);
  assert.deepEqual(wav.subarray(44), Buffer.concat([chunk0, chunk1]));
});

test('提交转写触发 Store 归档、日程事项提取与天璇语音指令路由', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'jws-audio-wake-'));
  const hub = createHub(config(dir), { startScheduler: false, clock: () => fixedNow });
  t.after(async () => { await hub.dispose(); rmSync(dir, { recursive: true, force: true }); });
  const url = await listen(hub);

  const startRes = await fetch(url + '/api/audio/sessions', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify({
      device: 'pi-zero-2w',
      clientSessionId: 'wake-cmd-1',
      source: 'pi-hfp',
      mode: 'call',
      codec: 'pcm16',
    }),
  });
  const { session } = await startRes.json();

  await fetch(`${url}/api/audio/sessions/${session.id}/chunks`, {
    method: 'POST',
    headers: {
      authorization: 'Bearer ' + token,
      'content-type': 'application/octet-stream',
      'x-jws-seq': '0',
    },
    body: Buffer.alloc(640, 1),
  });
  await fetch(`${url}/api/audio/sessions/${session.id}/finish`, {
    method: 'POST',
    headers: { authorization: 'Bearer ' + token },
  });

  // 推送带“天璇”唤醒词且含明确日程的转写文本
  const txRes = await fetch(`${url}/api/audio/sessions/${session.id}/transcript`, {
    method: 'POST',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify({
      text: '天璇，提醒我明天上午10点半给张总回电话',
      engine: 'sherpa-sensevoice',
      segments: [{ startMs: 0, endMs: 2500, speaker: 'user', text: '天璇，提醒我明天上午10点半给张总回电话' }],
    }),
  });
  assert.equal(txRes.status, 200);
  const txSession = await txRes.json();
  assert.equal(txSession.status, 'done');
  assert.ok(txSession.itemId);
  assert.equal(txSession.wakeCommandTriggered, true);
  assert.match(txSession.wakeCommandSummary ?? '', /已创建个人事项/);

  const archived = hub.store.get(txSession.itemId);
  assert.ok(archived);
  assert.equal(archived.kind, 'voice');
  assert.equal(archived.source, 'pi-hfp');

  const tasks = hub.assistant.list();
  assert.ok(tasks.some(task => task.title.includes('张总回电话')));

  // 重复提交转写不重复创建归档条目
  const txRes2 = await fetch(`${url}/api/audio/sessions/${session.id}/transcript`, {
    method: 'POST',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify({ text: '天璇，提醒我明天上午10点半给张总回电话' }),
  });
  const txSession2 = await txRes2.json();
  assert.equal(txSession2.itemId, txSession.itemId);
});

test('注入本地转写器在 finish 时自动转写并入库', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'jws-audio-transcriber-'));
  const hub = createHub(config(dir), {
    startScheduler: false,
    clock: () => fixedNow,
    transcriber: async (_session, filePath) => {
      assert.ok(existsSync(filePath));
      return { text: '今天先确认项目进度，下午继续联调。', engine: 'mock-whisper' };
    },
  });
  t.after(async () => { await hub.dispose(); rmSync(dir, { recursive: true, force: true }); });
  const url = await listen(hub);

  const { session } = await (await fetch(url + '/api/audio/sessions', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify({ device: 'desk-mic', clientSessionId: 'auto-tx-1', codec: 'pcm16' }),
  })).json();

  await fetch(`${url}/api/audio/sessions/${session.id}/chunks`, {
    method: 'POST',
    headers: {
      authorization: 'Bearer ' + token,
      'content-type': 'application/octet-stream',
      'x-jws-seq': '0',
    },
    body: Buffer.alloc(320, 2),
  });

  const finished = await (await fetch(`${url}/api/audio/sessions/${session.id}/finish`, {
    method: 'POST',
    headers: { authorization: 'Bearer ' + token },
  })).json();
  assert.equal(finished.status, 'done');
  assert.equal(finished.transcriptEngine, 'mock-whisper');
  assert.ok(finished.itemId);
});

test('跨平台实时同步客户端 scripts/audio-bridge/audio-sync-client.mjs --self-test 全链路闭环', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'jws-audio-cli-'));
  const spoolDir = join(dir, 'spool');
  const hub = createHub(config(dir), { startScheduler: false, clock: () => fixedNow });
  t.after(async () => { await hub.dispose(); rmSync(dir, { recursive: true, force: true }); });
  const url = await listen(hub);

  const clientPath = resolve(import.meta.dirname, '..', '..', 'scripts', 'audio-bridge', 'audio-sync-client.mjs');
  const { stdout } = await execFileAsync(process.execPath, [
    clientPath,
    '--self-test',
    '--hub', url,
    '--token', token,
    '--spool-dir', spoolDir,
    '--chunk-ms', '2000',
  ]);
  assert.match(stdout, /全链路闭环通过/);

  const sessions = hub.audio.list();
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0]!.mergedFile, 'full.wav');
  assert.equal(sessions[0]!.ackSeq, 1); // 3s @ 2s/chunk => seq 0 和 seq 1
});
