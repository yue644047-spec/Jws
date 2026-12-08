import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWrite } from '../atomic.ts';
import type {
  AppendChunkInput,
  AppendChunkResult,
  AudioChunkRecord,
  AudioCodec,
  AudioMode,
  AudioSession,
  AudioTranscriber,
  AudioTranscriptReadyResult,
  AudioTranscriptSegment,
} from './types.ts';

const VALID_CODECS: AudioCodec[] = ['pcm16', 'wav', 'opus', 'ogg', 'mp3', 'm4a'];
const VALID_MODES: AudioMode[] = ['call', 'meeting', 'voice-command', 'ambient'];
const CLIENT_SESSION_RE = /^[a-zA-Z0-9._:-]{1,128}$/;
const MAX_CHUNK_BYTES = 4 * 1024 * 1024;
const MAX_SESSION_BYTES = 200 * 1024 * 1024;
const MAX_CHUNKS = 100_000;

export class AudioError extends Error {
  status: number;
  missingSeqs?: number[];

  constructor(status: number, message: string, missingSeqs?: number[]) {
    super(message);
    this.status = status;
    if (missingSeqs) this.missingSeqs = missingSeqs;
  }
}

/**
 * Detect Tianxuan wake word at the start of a transcript and return the trailing command.
 */
export function detectTianxuanWake(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const match = trimmed.match(
    /^(?:[\s,，。.!！?？、~～]*(?:你好|嗨|hi|hello|hey)?[\s,，。.!！?？、]*)?天璇[\s,，:：。.!！?？、~～]*(.+)$/isu,
  );
  if (!match || !match[1]) return null;
  const cmd = match[1].trim();
  return cmd.length > 0 ? cmd : null;
}

function sha256Hex(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

function buildWavHeader(pcmBytes: number, sampleRate: number, channels: number, bitsPerSample = 16): Buffer {
  const header = Buffer.alloc(44);
  const blockAlign = channels * (bitsPerSample / 8);
  const byteRate = sampleRate * blockAlign;
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + pcmBytes, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(pcmBytes, 40);
  return header;
}

function contentTypeForFile(fileName: string): string {
  if (fileName.endsWith('.wav')) return 'audio/wav';
  if (fileName.endsWith('.ogg') || fileName.endsWith('.opus')) return 'audio/ogg';
  if (fileName.endsWith('.mp3')) return 'audio/mpeg';
  if (fileName.endsWith('.m4a')) return 'audio/mp4';
  return 'application/octet-stream';
}

function computeAckSeq(chunks: AudioChunkRecord[]): number {
  let expected = 0;
  for (const chunk of chunks) {
    if (chunk.seq === expected) expected++;
    else if (chunk.seq > expected) break;
  }
  return expected - 1;
}

function cloneSession(session: AudioSession): AudioSession {
  return {
    ...session,
    chunks: session.chunks.map(c => ({ ...c })),
    segments: session.segments.map(s => ({ ...s })),
  };
}

function validateSegments(raw: unknown): AudioTranscriptSegment[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new AudioError(400, 'segments 必须是数组');
  return raw.map(entry => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new AudioError(400, 'segments 元素必须是对象');
    }
    const row = entry as Record<string, unknown>;
    if (typeof row.text !== 'string' || !row.text.trim()) {
      throw new AudioError(400, 'segment.text 不能为空');
    }
    const seg: AudioTranscriptSegment = { text: row.text.trim() };
    if (typeof row.startMs === 'number' && Number.isFinite(row.startMs) && row.startMs >= 0) {
      seg.startMs = Math.round(row.startMs);
    }
    if (typeof row.endMs === 'number' && Number.isFinite(row.endMs) && row.endMs >= 0) {
      seg.endMs = Math.round(row.endMs);
    }
    if (typeof row.speaker === 'string' && row.speaker.trim()) {
      seg.speaker = row.speaker.trim().slice(0, 64);
    }
    return seg;
  });
}

export interface AudioIngestOptions {
  clock?: () => number;
  transcriber?: AudioTranscriber;
  onTranscriptReady?: (session: AudioSession) => Promise<AudioTranscriptReadyResult | void> | AudioTranscriptReadyResult | void;
}

/**
 * Durable chunked audio ingest, WAV/file assembly, and transcript/Tianxuan trigger service.
 * Stores per-session metadata in `audio/sessions/<id>/meta.json` as source of truth.
 */
export class AudioIngestService {
  readonly audioDir: string;
  private readonly sessionsDir: string;
  private readonly indexFile: string;
  private readonly clock: () => number;
  private readonly transcriber?: AudioTranscriber;
  private readonly onTranscriptReady?: (
    session: AudioSession,
  ) => Promise<AudioTranscriptReadyResult | void> | AudioTranscriptReadyResult | void;
  private readonly sessions = new Map<string, AudioSession>();
  private readonly byClientKey = new Map<string, string>();

  constructor(dataDir: string, options: AudioIngestOptions = {}) {
    this.audioDir = join(dataDir, 'audio');
    this.sessionsDir = join(this.audioDir, 'sessions');
    this.indexFile = join(this.audioDir, 'sessions.json');
    this.clock = options.clock ?? Date.now;
    if (options.transcriber) this.transcriber = options.transcriber;
    if (options.onTranscriptReady) this.onTranscriptReady = options.onTranscriptReady;
    mkdirSync(this.sessionsDir, { recursive: true });
    this.load();
  }

  private clientKey(device: string, clientSessionId: string): string {
    return JSON.stringify([device, clientSessionId]);
  }

  private sessionDir(sessionId: string): string {
    return join(this.sessionsDir, sessionId);
  }

  private load(): void {
    const entries = readdirSync(this.sessionsDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() || !/^[a-f0-9]{24}$/.test(entry.name)) continue;
      const metaPath = join(this.sessionsDir, entry.name, 'meta.json');
      if (!existsSync(metaPath)) continue;
      try {
        const parsed = JSON.parse(readFileSync(metaPath, 'utf8')) as AudioSession;
        if (!parsed || parsed.id !== entry.name || !Array.isArray(parsed.chunks)) continue;
        parsed.chunks.sort((a, b) => a.seq - b.seq);
        parsed.ackSeq = computeAckSeq(parsed.chunks);
        this.sessions.set(parsed.id, parsed);
        this.byClientKey.set(this.clientKey(parsed.device, parsed.clientSessionId), parsed.id);
      } catch {
        // Preserve corrupt meta file untouched without crashing startup.
      }
    }
    this.writeIndex();
  }

  private persistSession(session: AudioSession): void {
    const dir = this.sessionDir(session.id);
    mkdirSync(join(dir, 'chunks'), { recursive: true });
    atomicWrite(join(dir, 'meta.json'), JSON.stringify(session, null, 2) + '\n');
    this.writeIndex();
  }

  private writeIndex(): void {
    try {
      const summary = [...this.sessions.values()]
        .sort((a, b) => b.createdAt - a.createdAt)
        .map(s => ({
          id: s.id,
          device: s.device,
          clientSessionId: s.clientSessionId,
          source: s.source,
          mode: s.mode,
          codec: s.codec,
          status: s.status,
          totalBytes: s.totalBytes,
          totalDurationMs: s.totalDurationMs,
          ackSeq: s.ackSeq,
          itemId: s.itemId,
          wakeCommandTriggered: s.wakeCommandTriggered,
          createdAt: s.createdAt,
          updatedAt: s.updatedAt,
          finishedAt: s.finishedAt,
        }));
      atomicWrite(this.indexFile, JSON.stringify(summary, null, 2) + '\n');
    } catch {
      // Derived index failure must not break durable session metadata.
    }
  }

  startSession(raw: unknown): { session: AudioSession; created: boolean } {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new AudioError(400, '会话请求必须是 JSON 对象');
    }
    const row = raw as Record<string, unknown>;
    const device = typeof row.device === 'string' ? row.device.trim() : '';
    if (!device || device.length > 128 || device.includes('\0')) {
      throw new AudioError(400, 'device 不能为空且不能超过 128 字符');
    }
    const clientSessionId = typeof row.clientSessionId === 'string' ? row.clientSessionId.trim() : '';
    if (!CLIENT_SESSION_RE.test(clientSessionId)) {
      throw new AudioError(400, 'clientSessionId 必须为 1–128 位字母、数字或 . _ : -');
    }

    const key = this.clientKey(device, clientSessionId);
    const existingId = this.byClientKey.get(key);
    if (existingId) {
      const existing = this.sessions.get(existingId);
      if (existing) return { session: cloneSession(existing), created: false };
    }

    const source = typeof row.source === 'string' && row.source.trim()
      ? row.source.trim().slice(0, 64)
      : 'audio-bridge';
    const modeRaw = typeof row.mode === 'string' ? row.mode.trim() : 'call';
    if (!VALID_MODES.includes(modeRaw as AudioMode)) {
      throw new AudioError(400, '不支持的录音模式 mode');
    }
    const codecRaw = typeof row.codec === 'string' ? row.codec.trim().toLowerCase() : 'pcm16';
    if (!VALID_CODECS.includes(codecRaw as AudioCodec)) {
      throw new AudioError(400, '不支持的音频编码 codec');
    }
    const sampleRate = row.sampleRate === undefined ? 16000 : Number(row.sampleRate);
    if (!Number.isInteger(sampleRate) || sampleRate < 8000 || sampleRate > 48000) {
      throw new AudioError(400, 'sampleRate 必须为 8000–48000 的整数');
    }
    const channels = row.channels === undefined ? 1 : Number(row.channels);
    if (channels !== 1 && channels !== 2) {
      throw new AudioError(400, 'channels 只能为 1 或 2');
    }
    const title = typeof row.title === 'string' && row.title.trim()
      ? row.title.trim().slice(0, 200)
      : modeRaw === 'call' ? '通话录音' : modeRaw === 'voice-command' ? '天璇语音指令' : '实时录音';
    const createdAt = typeof row.createdAt === 'number' && Number.isSafeInteger(row.createdAt) && row.createdAt >= 0
      ? row.createdAt
      : this.clock();

    const session: AudioSession = {
      id: randomBytes(12).toString('hex'),
      device,
      clientSessionId,
      source,
      mode: modeRaw as AudioMode,
      codec: codecRaw as AudioCodec,
      sampleRate,
      channels,
      title,
      status: 'recording',
      chunks: [],
      totalBytes: 0,
      totalDurationMs: 0,
      ackSeq: -1,
      mergedFile: null,
      transcript: null,
      segments: [],
      transcriptEngine: null,
      itemId: null,
      wakeCommandTriggered: false,
      wakeCommandSummary: null,
      createdAt,
      updatedAt: this.clock(),
      finishedAt: null,
      error: null,
    };

    this.sessions.set(session.id, session);
    this.byClientKey.set(key, session.id);
    this.persistSession(session);
    return { session: cloneSession(session), created: true };
  }

  appendChunk(sessionId: string, input: AppendChunkInput): AppendChunkResult {
    const session = this.sessions.get(sessionId);
    if (!session) throw new AudioError(404, '录音会话不存在');
    if (session.status !== 'recording') {
      throw new AudioError(409, '录音会话已结束，不能继续追加分片');
    }
    if (!Number.isInteger(input.seq) || input.seq < 0 || input.seq > MAX_CHUNKS) {
      throw new AudioError(400, 'seq 必须为 0–100000 的整数');
    }
    if (!Buffer.isBuffer(input.bytes) || input.bytes.length === 0) {
      throw new AudioError(400, '音频分片不能为空');
    }
    if (input.bytes.length > MAX_CHUNK_BYTES) {
      throw new AudioError(413, '单个音频分片不能超过 4 MiB');
    }

    const digest = sha256Hex(input.bytes);
    if (input.sha256 !== undefined) {
      const normalized = input.sha256.trim().toLowerCase();
      if (!/^[a-f0-9]{64}$/.test(normalized) || normalized !== digest) {
        throw new AudioError(400, '分片 SHA-256 校验失败');
      }
    }

    const existing = session.chunks.find(c => c.seq === input.seq);
    if (existing) {
      if (existing.sha256 === digest) {
        return {
          accepted: true,
          duplicate: true,
          sessionId: session.id,
          seq: input.seq,
          ackSeq: session.ackSeq,
          totalBytes: session.totalBytes,
          chunkCount: session.chunks.length,
        };
      }
      throw new AudioError(409, `分片序号 ${input.seq} 冲突，内容不一致`);
    }

    if (session.totalBytes + input.bytes.length > MAX_SESSION_BYTES) {
      throw new AudioError(413, '单次录音总大小超过 200 MiB 上限');
    }

    const fileName = `${String(input.seq).padStart(6, '0')}.bin`;
    const chunkPath = join(this.sessionDir(session.id), 'chunks', fileName);
    mkdirSync(join(this.sessionDir(session.id), 'chunks'), { recursive: true });
    atomicWrite(chunkPath, input.bytes);

    const durationMs = typeof input.durationMs === 'number' && Number.isFinite(input.durationMs) && input.durationMs >= 0
      ? Math.round(input.durationMs)
      : 0;
    const now = this.clock();
    const record: AudioChunkRecord = {
      seq: input.seq,
      bytes: input.bytes.length,
      sha256: digest,
      durationMs,
      receivedAt: now,
      file: fileName,
    };
    if (typeof input.partialTranscript === 'string' && input.partialTranscript.trim()) {
      record.partialTranscript = input.partialTranscript.trim().slice(0, 4000);
    }

    session.chunks.push(record);
    session.chunks.sort((a, b) => a.seq - b.seq);
    session.totalBytes += input.bytes.length;
    session.totalDurationMs += durationMs;
    session.ackSeq = computeAckSeq(session.chunks);
    session.updatedAt = now;
    this.persistSession(session);

    return {
      accepted: true,
      duplicate: false,
      sessionId: session.id,
      seq: input.seq,
      ackSeq: session.ackSeq,
      totalBytes: session.totalBytes,
      chunkCount: session.chunks.length,
    };
  }

  async finishSession(sessionId: string, raw: unknown = {}): Promise<AudioSession> {
    const session = this.sessions.get(sessionId);
    if (!session) throw new AudioError(404, '录音会话不存在');
    if (raw !== undefined && (typeof raw !== 'object' || raw === null || Array.isArray(raw))) {
      throw new AudioError(400, '结束请求必须是 JSON 对象');
    }
    const row = (raw ?? {}) as Record<string, unknown>;

    if (session.status === 'done' && session.mergedFile) {
      return cloneSession(session);
    }

    if (session.chunks.length === 0 && typeof row.transcript !== 'string') {
      throw new AudioError(400, '会话尚未收到任何音频分片');
    }

    const receivedSeqs = new Set(session.chunks.map(c => c.seq));
    const missingSeqs: number[] = [];
    let expectedCount = session.chunks.length > 0 ? session.chunks[session.chunks.length - 1]!.seq + 1 : 0;
    if (row.totalChunks !== undefined) {
      const tc = Number(row.totalChunks);
      if (!Number.isInteger(tc) || tc < 0 || tc > MAX_CHUNKS) {
        throw new AudioError(400, 'totalChunks 参数无效');
      }
      expectedCount = tc;
    }
    for (let seq = 0; seq < expectedCount; seq++) {
      if (!receivedSeqs.has(seq)) missingSeqs.push(seq);
    }
    if (missingSeqs.length > 0) {
      throw new AudioError(409, `存在 ${missingSeqs.length} 个缺失分片，请补传后重试`, missingSeqs);
    }

    const ext = session.codec === 'pcm16' ? 'wav' : session.codec;
    const mergedFileName = `full.${ext}`;
    const mergedPath = join(this.sessionDir(session.id), mergedFileName);

    if (session.chunks.length > 0) {
      const chunkBuffers = session.chunks.map(c =>
        readFileSync(join(this.sessionDir(session.id), 'chunks', c.file)),
      );
      const payload = Buffer.concat(chunkBuffers);
      const output = session.codec === 'pcm16'
        ? Buffer.concat([buildWavHeader(payload.length, session.sampleRate, session.channels), payload])
        : payload;
      atomicWrite(mergedPath, output);
      session.mergedFile = mergedFileName;
    }

    const now = this.clock();
    session.finishedAt = typeof row.endedAt === 'number' && Number.isSafeInteger(row.endedAt) ? row.endedAt : now;
    session.updatedAt = now;

    if (typeof row.transcript === 'string' && row.transcript.trim()) {
      session.transcript = row.transcript.trim();
      session.segments = validateSegments(row.segments);
      session.transcriptEngine = typeof row.engine === 'string' && row.engine.trim()
        ? row.engine.trim().slice(0, 64)
        : 'client';
      await this.finalizeTranscript(session);
      return cloneSession(session);
    }

    if (this.transcriber && session.mergedFile) {
      session.status = 'transcribing';
      session.error = null;
      this.persistSession(session);
      try {
        const result = await this.transcriber(cloneSession(session), mergedPath);
        if (result && result.text.trim()) {
          session.transcript = result.text.trim();
          session.segments = result.segments ?? [];
          session.transcriptEngine = result.engine?.trim() || 'local-asr';
          await this.finalizeTranscript(session);
          return cloneSession(session);
        }
      } catch (err) {
        session.status = 'failed';
        session.error = err instanceof Error ? err.message : '音频转写失败';
        session.updatedAt = this.clock();
        this.persistSession(session);
        return cloneSession(session);
      }
    }

    session.status = 'transcribing';
    session.error = null;
    this.persistSession(session);
    return cloneSession(session);
  }

  async submitTranscript(sessionId: string, raw: unknown): Promise<AudioSession> {
    const session = this.sessions.get(sessionId);
    if (!session) throw new AudioError(404, '录音会话不存在');
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new AudioError(400, '转写提交必须是 JSON 对象');
    }
    const row = raw as Record<string, unknown>;
    const text = typeof row.text === 'string' ? row.text.trim() : '';
    if (!text) throw new AudioError(400, '转写文本不能为空');

    session.transcript = text;
    session.segments = validateSegments(row.segments);
    session.transcriptEngine = typeof row.engine === 'string' && row.engine.trim()
      ? row.engine.trim().slice(0, 64)
      : 'external-asr';
    session.error = null;
    await this.finalizeTranscript(session);
    return cloneSession(session);
  }

  private async finalizeTranscript(session: AudioSession): Promise<void> {
    if (this.onTranscriptReady && session.transcript && !session.itemId) {
      const outcome = await this.onTranscriptReady(cloneSession(session));
      if (outcome) {
        if (outcome.itemId) session.itemId = outcome.itemId;
        if (outcome.wakeCommandTriggered !== undefined) {
          session.wakeCommandTriggered = outcome.wakeCommandTriggered;
        }
        if (outcome.wakeCommandSummary !== undefined) {
          session.wakeCommandSummary = outcome.wakeCommandSummary;
        }
      }
    }
    session.status = 'done';
    session.updatedAt = this.clock();
    this.persistSession(session);
  }

  list(limit = 50): AudioSession[] {
    return [...this.sessions.values()]
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, limit)
      .map(cloneSession);
  }

  get(sessionId: string): AudioSession | null {
    const session = this.sessions.get(sessionId);
    return session ? cloneSession(session) : null;
  }

  getFile(sessionId: string): { bytes: Buffer; fileName: string; contentType: string } | null {
    const session = this.sessions.get(sessionId);
    if (!session || !session.mergedFile) return null;
    const filePath = join(this.sessionDir(session.id), session.mergedFile);
    if (!existsSync(filePath)) return null;
    return {
      bytes: readFileSync(filePath),
      fileName: session.mergedFile,
      contentType: contentTypeForFile(session.mergedFile),
    };
  }
}
