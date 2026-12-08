#!/usr/bin/env node
/**
 * Jws 独立硬件实时录音同步客户端（零依赖，支持 Raspberry Pi Linux 与 Windows）
 *
 * 典型用法：
 *   1) 零硬件端到端自检：
 *      node scripts/audio-bridge/audio-sync-client.mjs --self-test --hub http://127.0.0.1:7788
 *
 *   2) 树莓派 PipeWire 蓝牙 HFP 通话录音实时推流：
 *      parec --format=s16le --rate=16000 --channels=2 -d <HFP_SOURCE_ID> | \
 *        node scripts/audio-bridge/audio-sync-client.mjs --stdin --source pi-hfp --mode call --channels 2
 */

import { createHash, randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..', '..');

function printHelp() {
  console.log(`Jws 独立硬件实时录音同步客户端

参数：
  --hub <url>           Jws Hub 地址（默认 http://127.0.0.1:7788）
  --token <token>       Hub 鉴权密钥（默认读取 JWS_TOKEN 或 hub/config.json）
  --device <id>         设备标识（默认 <hostname>-audio-bridge）
  --source <name>       来源标识（如 pi-hfp / esp32 / desktop-bridge）
  --mode <mode>         call | meeting | voice-command | ambient（默认 call）
  --codec <codec>       pcm16 | wav | opus | ogg | mp3 | m4a（默认 pcm16）
  --sample-rate <hz>    采样率，默认 16000
  --channels <1|2>      声道数，默认 1（双声道通话分离可设为 2）
  --chunk-ms <ms>       每片实时推送间隔毫秒数（默认 2000）
  --title <text>        会话标题
  --spool-dir <dir>     本地离线防丢缓冲目录（收到 Hub ACK 后才删除分片）
  --stdin               从标准输入实时读取 PCM16 流并切片上传
  --flush-only          仅补传本地 spool 目录中未送达的历史录音后退出
  --self-test           生成 3 秒测试正弦波 PCM16，走完分片落盘/上传/合成 WAV 闭环
  --help                显示本帮助

树莓派 PipeWire HFP 实况接入示例：
  parec --format=s16le --rate=16000 --channels=2 | \\
    node audio-sync-client.mjs --stdin --hub http://192.168.1.10:7788 --token <TOKEN> --source pi-hfp --channels 2
`);
}

function parseArgs(argv) {
  const opts = {
    hub: process.env.JWS_HUB_URL || 'http://127.0.0.1:7788',
    token: process.env.JWS_TOKEN || '',
    device: `${hostname()}-audio-bridge`,
    source: process.platform === 'linux' ? 'pi-hfp' : 'desktop-bridge',
    mode: 'call',
    codec: 'pcm16',
    sampleRate: 16000,
    channels: 1,
    chunkMs: 2000,
    title: '',
    spoolDir: join(tmpdir(), 'jws-audio-spool'),
    stdin: false,
    flushOnly: false,
    selfTest: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`参数 ${arg} 缺少取值`);
      return argv[++i];
    };
    if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--stdin') opts.stdin = true;
    else if (arg === '--flush-only') opts.flushOnly = true;
    else if (arg === '--self-test') opts.selfTest = true;
    else if (arg === '--hub') opts.hub = next().replace(/\/+$/, '');
    else if (arg === '--token') opts.token = next();
    else if (arg === '--device') opts.device = next();
    else if (arg === '--source') opts.source = next();
    else if (arg === '--mode') opts.mode = next();
    else if (arg === '--codec') opts.codec = next();
    else if (arg === '--sample-rate') opts.sampleRate = Number(next());
    else if (arg === '--channels') opts.channels = Number(next());
    else if (arg === '--chunk-ms') opts.chunkMs = Number(next());
    else if (arg === '--title') opts.title = next();
    else if (arg === '--spool-dir') opts.spoolDir = resolve(next());
    else throw new Error(`未知参数: ${arg}`);
  }
  if (!opts.token) {
    const localCfg = join(REPO_ROOT, 'hub', 'config.json');
    if (existsSync(localCfg)) {
      try {
        const parsed = JSON.parse(readFileSync(localCfg, 'utf8'));
        if (typeof parsed.token === 'string') opts.token = parsed.token;
      } catch {
        // ignore invalid local config
      }
    }
  }
  return opts;
}

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function atomicWrite(filePath, data) {
  const tmp = `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(tmp, data);
  renameSync(tmp, filePath);
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function requestJson(url, token, init = {}) {
  const res = await fetch(url, {
    ...init,
    headers: {
      authorization: `Bearer ${token}`,
      ...(init.headers || {}),
    },
  });
  const text = await res.text();
  let parsed = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = { raw: text };
  }
  if (!res.ok) {
    const err = new Error(parsed?.error || `HTTP ${res.status}`);
    err.status = res.status;
    err.body = parsed;
    throw err;
  }
  return parsed;
}

async function withRetry(fn, label, maxAttempts = 6) {
  let delay = 500;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (err && typeof err.status === 'number' && err.status >= 400 && err.status < 500 && err.status !== 409) {
        throw err;
      }
      if (attempt === maxAttempts) throw err;
      console.error(`[audio-sync] ${label} 失败(${attempt}/${maxAttempts}): ${err.message}，${delay}ms 后重试`);
      await sleep(delay);
      delay = Math.min(delay * 2, 5000);
    }
  }
}

class SpoolSession {
  constructor(opts, clientSessionId) {
    this.opts = opts;
    this.clientSessionId = clientSessionId;
    this.dir = join(opts.spoolDir, clientSessionId);
    this.metaPath = join(this.dir, 'session.json');
    mkdirSync(this.dir, { recursive: true });
    if (existsSync(this.metaPath)) {
      this.meta = JSON.parse(readFileSync(this.metaPath, 'utf8'));
    } else {
      this.meta = {
        clientSessionId,
        hubSessionId: null,
        totalChunks: null,
        finished: false,
        nextSeq: 0,
        createdAt: Date.now(),
      };
      atomicWrite(this.metaPath, JSON.stringify(this.meta, null, 2));
    }
  }

  async ensureHubSession() {
    if (this.meta.hubSessionId) return this.meta.hubSessionId;
    const out = await withRetry(
      () =>
        requestJson(`${this.opts.hub}/api/audio/sessions`, this.opts.token, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            device: this.opts.device,
            clientSessionId: this.clientSessionId,
            source: this.opts.source,
            mode: this.opts.mode,
            codec: this.opts.codec,
            sampleRate: this.opts.sampleRate,
            channels: this.opts.channels,
            title: this.opts.title || undefined,
            createdAt: this.meta.createdAt,
          }),
        }),
      '创建会话',
    );
    this.meta.hubSessionId = out.session.id;
    atomicWrite(this.metaPath, JSON.stringify(this.meta, null, 2));
    return this.meta.hubSessionId;
  }

  enqueueChunk(bytes, durationMs) {
    const seq = this.meta.nextSeq++;
    const fileName = `${String(seq).padStart(6, '0')}.bin`;
    atomicWrite(join(this.dir, fileName), bytes);
    atomicWrite(this.metaPath, JSON.stringify(this.meta, null, 2));
    return { seq, fileName, bytes };
  }

  async uploadChunk(seq, fileName, durationMs) {
    const filePath = join(this.dir, fileName);
    if (!existsSync(filePath)) return;
    const bytes = readFileSync(filePath);
    const digest = sha256(bytes);
    const sessionId = await this.ensureHubSession();
    const ack = await withRetry(
      () =>
        requestJson(`${this.opts.hub}/api/audio/sessions/${sessionId}/chunks`, this.opts.token, {
          method: 'POST',
          headers: {
            'content-type': 'application/octet-stream',
            'x-jws-seq': String(seq),
            'x-jws-sha256': digest,
            'x-jws-duration-ms': String(Math.round(durationMs)),
          },
          body: bytes,
        }),
      `上传分片 #${seq}`,
    );
    if (ack && ack.accepted === true && ack.seq === seq) {
      rmSync(filePath, { force: true });
    } else {
      throw new Error(`Hub 确认异常: ${JSON.stringify(ack)}`);
    }
    return ack;
  }

  async flushPendingChunks(durationMs) {
    const files = readdirSync(this.dir)
      .filter(name => /^\d{6}\.bin$/.test(name))
      .sort();
    for (const fileName of files) {
      const seq = Number(fileName.slice(0, 6));
      await this.uploadChunk(seq, fileName, durationMs);
    }
  }

  async finish() {
    this.meta.totalChunks = this.meta.nextSeq;
    atomicWrite(this.metaPath, JSON.stringify(this.meta, null, 2));
    await this.flushPendingChunks(this.opts.chunkMs);
    if (this.meta.nextSeq === 0) {
      rmSync(this.dir, { recursive: true, force: true });
      return null;
    }
    const sessionId = await this.ensureHubSession();
    const finished = await withRetry(
      () =>
        requestJson(`${this.opts.hub}/api/audio/sessions/${sessionId}/finish`, this.opts.token, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            totalChunks: this.meta.totalChunks,
            endedAt: Date.now(),
          }),
        }),
      '完成合成',
    );
    this.meta.finished = true;
    rmSync(this.dir, { recursive: true, force: true });
    return finished;
  }
}

async function flushOldSpools(opts) {
  if (!existsSync(opts.spoolDir)) return 0;
  let flushed = 0;
  const dirs = readdirSync(opts.spoolDir, { withFileTypes: true });
  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    const metaPath = join(opts.spoolDir, d.name, 'session.json');
    if (!existsSync(metaPath)) continue;
    const spool = new SpoolSession(opts, d.name);
    await spool.flushPendingChunks(opts.chunkMs);
    if (spool.meta.totalChunks !== null) {
      await spool.finish();
    }
    flushed++;
  }
  return flushed;
}

function generateSinePcm16(sampleRate, channels, durationSec, freqHz = 440) {
  const totalFrames = Math.floor(sampleRate * durationSec);
  const buf = Buffer.alloc(totalFrames * channels * 2);
  for (let i = 0; i < totalFrames; i++) {
    const sample = Math.round(Math.sin((2 * Math.PI * freqHz * i) / sampleRate) * 12000);
    for (let ch = 0; ch < channels; ch++) {
      buf.writeInt16LE(sample, (i * channels + ch) * 2);
    }
  }
  return buf;
}

async function runSelfTest(opts) {
  const bytesPerSec = opts.sampleRate * opts.channels * 2;
  const chunkBytes = Math.max(320, Math.floor((bytesPerSec * opts.chunkMs) / 1000));
  const pcm = generateSinePcm16(opts.sampleRate, opts.channels, 3.0, 440);
  const clientSessionId = `selftest-${Date.now()}-${randomBytes(3).toString('hex')}`;
  const spool = new SpoolSession({ ...opts, title: opts.title || '独立硬件音频自检 (3s 正弦波)' }, clientSessionId);

  console.log(`[self-test] 目标 Hub: ${opts.hub}`);
  console.log(`[self-test] 生成 3 秒 PCM16 音频 (${pcm.length} bytes)，按每片 ${opts.chunkMs}ms 实时推送...`);

  let offset = 0;
  while (offset < pcm.length) {
    const slice = pcm.subarray(offset, Math.min(offset + chunkBytes, pcm.length));
    const durationMs = (slice.length / bytesPerSec) * 1000;
    const queued = spool.enqueueChunk(slice, durationMs);
    const ack = await spool.uploadChunk(queued.seq, queued.fileName, durationMs);
    console.log(`[self-test] 分片 #${queued.seq} (${slice.length} B) 已确认, ackSeq=${ack.ackSeq}`);
    offset += slice.length;
  }

  const finished = await spool.finish();
  const fileRes = await fetch(`${opts.hub}/api/audio/sessions/${finished.id}/file`, {
    headers: { authorization: `Bearer ${opts.token}` },
  });
  if (!fileRes.ok) throw new Error(`下载合成文件失败: HTTP ${fileRes.status}`);
  const wav = Buffer.from(await fileRes.arrayBuffer());
  const isWav = wav.subarray(0, 4).toString('ascii') === 'RIFF' && wav.subarray(8, 12).toString('ascii') === 'WAVE';
  if (!isWav || wav.length !== 44 + pcm.length) {
    throw new Error(`WAV 校验异常: isWav=${isWav}, len=${wav.length}, expected=${44 + pcm.length}`);
  }
  console.log(`[self-test] ✅ 全链路闭环通过！sessionId=${finished.id}, mergedFile=${finished.mergedFile}, wavBytes=${wav.length}`);
}

async function runStdinStream(opts) {
  const bytesPerSec = opts.sampleRate * opts.channels * 2;
  const chunkBytes = Math.max(320, Math.floor((bytesPerSec * opts.chunkMs) / 1000));
  const clientSessionId = `stream-${Date.now()}-${randomBytes(3).toString('hex')}`;
  const spool = new SpoolSession(opts, clientSessionId);

  let pending = Buffer.alloc(0);
  let chain = Promise.resolve();
  let closing = false;

  const pushSlice = slice => {
    const durationMs = (slice.length / bytesPerSec) * 1000;
    const queued = spool.enqueueChunk(slice, durationMs);
    chain = chain.then(() =>
      spool.uploadChunk(queued.seq, queued.fileName, durationMs).catch(err => {
        console.error(`[audio-sync] 分片 #${queued.seq} 暂存本地队列，稍后重传: ${err.message}`);
      }),
    );
  };

  process.stdin.on('data', data => {
    pending = Buffer.concat([pending, data]);
    while (pending.length >= chunkBytes) {
      const slice = pending.subarray(0, chunkBytes);
      pending = pending.subarray(chunkBytes);
      pushSlice(slice);
    }
  });

  const finalize = async () => {
    if (closing) return;
    closing = true;
    if (pending.length > 0) {
      pushSlice(pending);
      pending = Buffer.alloc(0);
    }
    await chain;
    const finished = await spool.finish();
    if (finished) {
      console.log(`[audio-sync] 会话已同步完成: id=${finished.id}, status=${finished.status}, bytes=${finished.totalBytes}`);
    }
    process.exit(0);
  };

  process.stdin.on('end', () => { void finalize(); });
  process.on('SIGINT', () => { void finalize(); });
  process.on('SIGTERM', () => { void finalize(); });
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }
  if (!opts.token) {
    throw new Error('缺少 Hub 鉴权 token，请传 --token 或设置环境变量 JWS_TOKEN');
  }
  mkdirSync(opts.spoolDir, { recursive: true });
  const flushed = await flushOldSpools(opts);
  if (flushed > 0) {
    console.log(`[audio-sync] 已补传 ${flushed} 个离线缓冲会话`);
  }
  if (opts.flushOnly) return;
  if (opts.selfTest) {
    await runSelfTest(opts);
    return;
  }
  if (opts.stdin) {
    await runStdinStream(opts);
    return;
  }
  printHelp();
}

main().catch(err => {
  console.error(`[audio-sync] 错误: ${err.message}`);
  process.exit(1);
});
