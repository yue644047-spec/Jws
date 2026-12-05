export type LiveMessageStatus = 'queued' | 'generating' | 'draft' | 'published' | 'dismissed' | 'failed' | 'adopted';
export interface LiveMessage {
  id: string;
  nickname: string;
  text: string;
  source: 'ocr' | 'manual' | 'bridge';
  kind: 'question' | 'suggestion' | 'other';
  status: LiveMessageStatus;
  repeats: number;
  createdAt: number;
  answer: string;
  error: string | null;
}
export interface LiveSettings {
  enabled: boolean;
  autoReply: boolean;
  cooldownSeconds: number;
  ocrPort: number;
  threadId: string | null;
}
export interface LivePublication {
  id: string;
  messageId: string;
  nickname: string;
  question: string;
  answer: string;
  publishedAt: number;
}
export interface LiveContext {
  projectName: string;
  topic: string;
  status: string;
  stages: Array<{ title: string; status: string }>;
}
export interface LiveSnapshot {
  revision: number;
  settings: LiveSettings;
  messages: LiveMessage[];
  publication: LivePublication | null;
  generatingId: string | null;
  lastError: string | null;
  lastFrameAt: number | null;
  ocrDurationMs: number | null;
  frames: number;
  context: LiveContext;
}
export interface LiveAudienceState {
  publication: LivePublication | null;
  enabled: boolean;
  projectName: string;
  topic: string;
}
