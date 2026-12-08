export type AudioTrack = 'private_headset' | 'public_broadcast';

export type VoiceCommandTier = 'deterministic' | 'lead_forward' | 'ignored' | 'blocked_wake_lock';

export type VoiceDirectAction =
  | 'emergency_stop'
  | 'resume_run'
  | 'switch_project'
  | 'switch_scene'
  | 'report_progress'
  | 'interrupt_tts'
  | 'forward_lead'
  | 'forward_agent_builder'
  | 'none';

export interface VoiceSettings {
  enabled: boolean;
  wakeWord: string;
  liveWakeLock: boolean;
  autoReadPublicProgress: boolean;
  asrProvider: 'sherpa-sensevoice' | 'browser-web-speech' | 'whisper-local';
  ttsVoice: string;
}

export interface TtsBroadcastItem {
  id: string;
  track: AudioTrack;
  text: string;
  source: string;
  status: 'queued' | 'speaking' | 'done' | 'interrupted';
  createdAt: number;
}

export interface VoiceCommandLog {
  id: string;
  rawText: string;
  normalizedText: string;
  pushToTalk: boolean;
  tier: VoiceCommandTier;
  action: VoiceDirectAction;
  summary: string;
  createdAt: number;
}

export interface BroadcastScene {
  id: string;
  label: string;
  obsSceneName: string;
  keywords: string[];
}

export interface ObsBridgeStatus {
  available: boolean;
  executablePath: string | null;
  mode: 'obs_cli' | 'local_stage_fallback';
  activeSceneId: string;
  lastSwitchNote: string;
}

export interface DanmakuSuggestionDraft {
  id: string;
  nickname: string;
  rawText: string;
  sanitizedText: string;
  wrappedUntrusted: string;
  injectionFlagged: boolean;
  injectionSignals: string[];
  kind: 'suggestion' | 'question' | 'other';
  status: 'pending' | 'adopted_to_lead' | 'dismissed';
  adoptedProjectId?: string;
  createdAt: number;
}

export interface PublicStageSnapshot {
  projectName: string;
  runStatus: string;
  flowTitle: string;
  nodes: Array<{ title: string; status: string }>;
  recentMilestones: Array<{ headline: string; createdAt: number }>;
  activeSceneId: string;
  activeSceneLabel: string;
  updatedAt: number;
}

export interface Phase4AddonSnapshot {
  voice: VoiceSettings;
  activeProjectId: string | null;
  obs: ObsBridgeStatus;
  scenes: BroadcastScene[];
  ttsQueue: TtsBroadcastItem[];
  commandLogs: VoiceCommandLog[];
  suggestionDrafts: DanmakuSuggestionDraft[];
  publicStage: PublicStageSnapshot;
}
