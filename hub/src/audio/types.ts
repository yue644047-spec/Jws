export type AudioCodec = 'pcm16' | 'wav' | 'opus' | 'ogg' | 'mp3' | 'm4a';

export type AudioMode = 'call' | 'meeting' | 'voice-command' | 'ambient';

export type AudioSessionStatus = 'recording' | 'transcribing' | 'done' | 'failed';

export interface AudioChunkRecord {
  seq: number;
  bytes: number;
  sha256: string;
  durationMs: number;
  receivedAt: number;
  file: string;
  partialTranscript?: string;
}

export interface AudioTranscriptSegment {
  startMs?: number;
  endMs?: number;
  speaker?: string;
  text: string;
}

export interface AudioSession {
  id: string;
  device: string;
  clientSessionId: string;
  source: string;
  mode: AudioMode;
  codec: AudioCodec;
  sampleRate: number;
  channels: number;
  title: string;
  status: AudioSessionStatus;
  chunks: AudioChunkRecord[];
  totalBytes: number;
  totalDurationMs: number;
  ackSeq: number;
  mergedFile: string | null;
  transcript: string | null;
  segments: AudioTranscriptSegment[];
  transcriptEngine: string | null;
  itemId: string | null;
  wakeCommandTriggered: boolean;
  wakeCommandSummary: string | null;
  createdAt: number;
  updatedAt: number;
  finishedAt: number | null;
  error: string | null;
}

export interface AudioTranscriptResult {
  text: string;
  segments?: AudioTranscriptSegment[];
  engine?: string;
}

export type AudioTranscriber = (
  session: AudioSession,
  filePath: string,
) => Promise<AudioTranscriptResult | null>;

export interface AudioTranscriptReadyResult {
  itemId?: string;
  wakeCommandTriggered?: boolean;
  wakeCommandSummary?: string;
}

export interface AppendChunkInput {
  seq: number;
  bytes: Buffer;
  sha256?: string;
  durationMs?: number;
  partialTranscript?: string;
}

export interface AppendChunkResult {
  accepted: true;
  duplicate: boolean;
  sessionId: string;
  seq: number;
  ackSeq: number;
  totalBytes: number;
  chunkCount: number;
}
