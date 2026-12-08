import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type {
  AudioTrack,
  BroadcastScene,
  DanmakuSuggestionDraft,
  ObsBridgeStatus,
  Phase4AddonSnapshot,
  PublicStageSnapshot,
  TtsBroadcastItem,
  VoiceCommandLog,
  VoiceSettings,
} from '../shared/voice-live.ts';
import type { StudioConfig } from './config.ts';
import { DirectorError } from './director-db.ts';
import type { DirectorService } from './director-engine.ts';
import { resolveOnPath } from './executables.ts';
import { sanitizeLogText, wrapUntrustedContent } from './tool-gateway.ts';

export class VoiceLiveAddonError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const DEFAULT_VOICE_SETTINGS: VoiceSettings = {
  enabled: false,
  wakeWord: '天璇',
  liveWakeLock: true,
  autoReadPublicProgress: true,
  asrProvider: 'browser-web-speech',
  ttsVoice: 'zh-CN',
};

const DEFAULT_SCENES: BroadcastScene[] = [
  { id: 'scene-code', label: '代码实况镜头', obsSceneName: 'Jws-CodeStage', keywords: ['代码', '编码', '源码', '编辑器'] },
  { id: 'scene-flow', label: '流程画布镜头', obsSceneName: 'Jws-FlowCanvas', keywords: ['流程', '流程图', '画布', 'flow', '架构'] },
  { id: 'scene-playtest', label: '试玩演示镜头', obsSceneName: 'Jws-Playtest', keywords: ['试玩', '游戏', '演示', '画面', 'playtest'] },
  { id: 'scene-qa', label: '问答字幕镜头', obsSceneName: 'Jws-AudienceQA', keywords: ['问答', '字幕', '弹幕', '互动'] },
];

export function sanitizePublicBroadcastText(raw: string): string {
  return sanitizeLogText(raw)
    .replace(/[A-Za-z]:\\[^\s"'<>|,;，；）】]+/gu, '[本机路径]')
    .replace(/\\\\[^\s"'<>|,;，；）】]+/gu, '[网络路径]')
    .replace(/(?:\/Users|\/home|\/tmp|\/var)\/[^\s"'<>|,;，；）】]+/gu, '[系统路径]')
    .replace(/\$\d+(?:\.\d+)?|\b\d+(?:\.\d+)?\s*USD\b/giu, '[内部费用]')
    .trim();
}

function classifySuggestionText(text: string): DanmakuSuggestionDraft['kind'] {
  if (/(?:加(?:个|一个|上|入|点)|建议|改成|改为|增加|新增|希望|能不能做|支持一下)/u.test(text)) {
    return 'suggestion';
  }
  if (/[?？]|怎么|如何|为什么|能否|是否|什么|哪里|多少|进度|做到哪|吗$/u.test(text)) {
    return 'question';
  }
  return 'other';
}

function execObsCli(executable: string, args: string[]): Promise<void> {
  return new Promise((resolveRun, rejectRun) => {
    execFile(executable, args, { timeout: 3000, windowsHide: true }, err => {
      if (err) rejectRun(err);
      else resolveRun();
    });
  });
}

export class VoiceLiveAddonService {
  private readonly config: StudioConfig;
  private readonly director: DirectorService;
  private readonly stateFile: string;
  private readonly now: () => number;
  private readonly obsExecutable: string | null;
  private readonly obsRunner: (args: string[]) => Promise<void>;

  private voice: VoiceSettings = { ...DEFAULT_VOICE_SETTINGS };
  private activeProjectId: string | null = null;
  private activeSceneId = 'scene-flow';
  private lastSwitchNote = '本地实况舞台已就绪';
  private ttsQueue: TtsBroadcastItem[] = [];
  private commandLogs: VoiceCommandLog[] = [];
  private suggestionDrafts: DanmakuSuggestionDraft[] = [];

  constructor(deps: {
    config: StudioConfig;
    director: DirectorService;
    execObs?: (args: string[]) => Promise<void>;
    now?: () => number;
    env?: NodeJS.ProcessEnv;
  }) {
    this.config = deps.config;
    this.director = deps.director;
    this.stateFile = join(deps.config.studioDataDir, 'voice-live-addon.json');
    this.now = deps.now ?? Date.now;
    this.obsExecutable = resolveOnPath('obs-cli', deps.env ?? process.env);
    this.obsRunner =
      deps.execObs ??
      (args =>
        this.obsExecutable
          ? execObsCli(this.obsExecutable, args)
          : Promise.resolve());

    this.loadState();
  }

  private loadState(): void {
    if (!existsSync(this.stateFile)) return;
    try {
      const saved = JSON.parse(readFileSync(this.stateFile, 'utf8')) as {
        voice?: Partial<VoiceSettings>;
        activeProjectId?: unknown;
        activeSceneId?: unknown;
      };
      if (saved.voice && typeof saved.voice === 'object') {
        this.voice = {
          ...DEFAULT_VOICE_SETTINGS,
          ...saved.voice,
          wakeWord: typeof saved.voice.wakeWord === 'string' && saved.voice.wakeWord.trim() ? saved.voice.wakeWord.trim() : '天璇',
        };
      }
      if (typeof saved.activeProjectId === 'string' && saved.activeProjectId.trim()) {
        this.activeProjectId = saved.activeProjectId.trim();
      }
      if (typeof saved.activeSceneId === 'string' && DEFAULT_SCENES.some(s => s.id === saved.activeSceneId)) {
        this.activeSceneId = saved.activeSceneId;
      }
    } catch {
      // Ignore corrupt optional addon config and keep safe defaults.
    }
  }

  private saveState(): void {
    mkdirSync(dirname(this.stateFile), { recursive: true });
    writeFileSync(
      this.stateFile + '.tmp',
      JSON.stringify(
        {
          voice: this.voice,
          activeProjectId: this.activeProjectId,
          activeSceneId: this.activeSceneId,
        },
        null,
        2,
      ),
      'utf8',
    );
    renameSync(this.stateFile + '.tmp', this.stateFile);
  }

  private resolveTargetProjectId(): string | null {
    const projects = this.director.listProjects();
    if (this.activeProjectId && projects.some(p => p.id === this.activeProjectId)) {
      return this.activeProjectId;
    }
    return projects[0]?.id ?? null;
  }

  private pushLog(entry: Omit<VoiceCommandLog, 'id' | 'createdAt'>): VoiceCommandLog {
    const item: VoiceCommandLog = {
      id: `vcmd-${randomUUID().slice(0, 8)}`,
      ...entry,
      createdAt: this.now(),
    };
    this.commandLogs = [item, ...this.commandLogs].slice(0, 40);
    return item;
  }

  enqueueTts(track: AudioTrack, rawText: string, source = 'system'): TtsBroadcastItem {
    const text = track === 'public_broadcast' ? sanitizePublicBroadcastText(rawText) : sanitizeLogText(rawText).trim();
    const item: TtsBroadcastItem = {
      id: `tts-${randomUUID().slice(0, 8)}`,
      track,
      text,
      source,
      status: 'speaking',
      createdAt: this.now(),
    };
    // Mark previous speaking items on the same track as done to avoid overlap.
    this.ttsQueue = [
      item,
      ...this.ttsQueue.map(existing =>
        existing.track === track && existing.status === 'speaking'
          ? { ...existing, status: 'done' as const }
          : existing,
      ),
    ].slice(0, 40);
    return item;
  }

  interruptTts(reason = 'user_barge_in'): { interruptedCount: number; reason: string; snapshot: Phase4AddonSnapshot } {
    let interruptedCount = 0;
    this.ttsQueue = this.ttsQueue.map(item => {
      if (item.status === 'speaking' || item.status === 'queued') {
        interruptedCount++;
        return { ...item, status: 'interrupted' as const };
      }
      return item;
    });
    return {
      interruptedCount,
      reason,
      snapshot: this.getSnapshot(),
    };
  }

  updateVoiceSettings(patch: Partial<VoiceSettings>): Phase4AddonSnapshot {
    this.voice = {
      ...this.voice,
      ...(typeof patch.enabled === 'boolean' ? { enabled: patch.enabled } : {}),
      ...(typeof patch.wakeWord === 'string' && patch.wakeWord.trim() ? { wakeWord: patch.wakeWord.trim().slice(0, 16) } : {}),
      ...(typeof patch.liveWakeLock === 'boolean' ? { liveWakeLock: patch.liveWakeLock } : {}),
      ...(typeof patch.autoReadPublicProgress === 'boolean' ? { autoReadPublicProgress: patch.autoReadPublicProgress } : {}),
      ...(patch.asrProvider === 'sherpa-sensevoice' || patch.asrProvider === 'browser-web-speech' || patch.asrProvider === 'whisper-local'
        ? { asrProvider: patch.asrProvider }
        : {}),
      ...(typeof patch.ttsVoice === 'string' && patch.ttsVoice.trim() ? { ttsVoice: patch.ttsVoice.trim() } : {}),
    };
    this.saveState();
    return this.getSnapshot();
  }

  selectProject(projectId: string): Phase4AddonSnapshot {
    this.director.db.getProject(projectId);
    this.activeProjectId = projectId;
    this.saveState();
    return this.getSnapshot();
  }

  async switchScene(sceneIdOrQuery: string): Promise<ObsBridgeStatus> {
    const q = sceneIdOrQuery.trim().toLowerCase();
    const matched =
      DEFAULT_SCENES.find(s => s.id.toLowerCase() === q || s.obsSceneName.toLowerCase() === q) ??
      DEFAULT_SCENES.find(s => s.keywords.some(kw => q.includes(kw)) || q.includes(s.label.replace('镜头', '')));
    if (!matched) {
      throw new VoiceLiveAddonError(404, `未识别到对应直播镜头: ${sceneIdOrQuery}`);
    }

    this.activeSceneId = matched.id;
    if (this.obsExecutable) {
      try {
        await this.obsRunner(['scene', 'switch', matched.obsSceneName]);
        this.lastSwitchNote = `已通过 obs-cli 切换场景至 ${matched.obsSceneName}`;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.lastSwitchNote = `obs-cli 调用未成功（${sanitizePublicBroadcastText(msg)}），已切至本机实况舞台镜头：${matched.label}`;
      }
    } else {
      this.lastSwitchNote = `未检测到 obs-cli，已在本机实况舞台切换镜头：${matched.label}`;
    }
    this.saveState();
    return this.getObsStatus();
  }

  private getObsStatus(): ObsBridgeStatus {
    return {
      available: this.obsExecutable !== null,
      executablePath: this.obsExecutable,
      mode: this.obsExecutable ? 'obs_cli' : 'local_stage_fallback',
      activeSceneId: this.activeSceneId,
      lastSwitchNote: this.lastSwitchNote,
    };
  }

  getPublicStageSnapshot(): PublicStageSnapshot {
    const pid = this.resolveTargetProjectId();
    const activeScene = DEFAULT_SCENES.find(s => s.id === this.activeSceneId) ?? DEFAULT_SCENES[1]!;
    if (!pid) {
      return {
        projectName: '当前暂无绑定项目',
        runStatus: 'idle',
        flowTitle: '等待开始研发',
        nodes: [],
        recentMilestones: [],
        activeSceneId: activeScene.id,
        activeSceneLabel: activeScene.label,
        updatedAt: this.now(),
      };
    }

    const detail = this.director.getProjectDetail(pid);
    return {
      projectName: detail.project.name,
      runStatus: detail.latestRun?.status ?? 'ready',
      flowTitle: detail.flow.title,
      nodes: detail.flow.nodes.map(n => ({ title: n.title, status: n.status })),
      recentMilestones: detail.events.slice(-5).reverse().map(e => ({
        headline: sanitizePublicBroadcastText(e.headline),
        createdAt: e.createdAt,
      })),
      activeSceneId: activeScene.id,
      activeSceneLabel: activeScene.label,
      updatedAt: this.now(),
    };
  }

  getSnapshot(): Phase4AddonSnapshot {
    return {
      voice: { ...this.voice },
      activeProjectId: this.resolveTargetProjectId(),
      obs: this.getObsStatus(),
      scenes: DEFAULT_SCENES,
      ttsQueue: [...this.ttsQueue],
      commandLogs: [...this.commandLogs],
      suggestionDrafts: [...this.suggestionDrafts],
      publicStage: this.getPublicStageSnapshot(),
    };
  }

  async handleVoiceCommand(input: { text: string; pushToTalk?: boolean }): Promise<{
    log: VoiceCommandLog;
    snapshot: Phase4AddonSnapshot;
  }> {
    const rawText = input.text.trim();
    if (!rawText) {
      throw new VoiceLiveAddonError(400, '语音指令文本不能为空');
    }
    const pushToTalk = Boolean(input.pushToTalk);

    if (!this.voice.enabled) {
      const log = this.pushLog({
        rawText,
        normalizedText: rawText,
        pushToTalk,
        tier: 'ignored',
        action: 'none',
        summary: '天璇语音增强包当前处于关闭状态，未执行任何操作（核心研发不受影响）。',
      });
      return { log, snapshot: this.getSnapshot() };
    }

    const wakeEscaped = this.voice.wakeWord.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
    const wakeMatch = new RegExp(`^${wakeEscaped}[，,、\\s:]*(.+)$`, 'iu').exec(rawText);
    const hasWakePrefix = Boolean(wakeMatch);

    if (this.voice.liveWakeLock && !pushToTalk) {
      const log = this.pushLog({
        rawText,
        normalizedText: rawText,
        pushToTalk,
        tier: 'blocked_wake_lock',
        action: 'none',
        summary: '已开启「直播防误唤醒锁」：仅接受按住说话（Push-to-Talk）指令，防止直播音箱外放自激。',
      });
      return { log, snapshot: this.getSnapshot() };
    }

    const normalized = (hasWakePrefix ? wakeMatch![1]! : rawText).trim();
    // Support instant barge-in: speaking interrupts any ongoing/queued TTS.
    this.interruptTts('voice_barge_in');

    // Tier 1: Deterministic direct control (no LLM call)
    if (/^(?:别说了|闭嘴|安静|停止播报|打断)$/u.test(normalized)) {
      const log = this.pushLog({
        rawText,
        normalizedText: normalized,
        pushToTalk,
        tier: 'deterministic',
        action: 'interrupt_tts',
        summary: '已立即打断当前语音播报。',
      });
      return { log, snapshot: this.getSnapshot() };
    }

    if (/(?:急停|紧急停止|立刻停止|暂停全部)/u.test(normalized)) {
      const pid = this.resolveTargetProjectId();
      if (!pid) throw new VoiceLiveAddonError(400, '当前没有可急停的项目');
      const detail = this.director.getProjectDetail(pid);
      if (detail.latestRun && (detail.latestRun.status === 'running' || detail.latestRun.status === 'merging_packaging')) {
        await this.director.emergencyStop(detail.latestRun.id);
      }
      this.enqueueTts('private_headset', `项目「${detail.project.name}」已执行语音急停，Worktree 现场已完整保留。`, 'deterministic');
      if (this.voice.autoReadPublicProgress) {
        this.enqueueTts('public_broadcast', `项目「${detail.project.name}」已暂停等待确认。`, 'deterministic');
      }
      const log = this.pushLog({
        rawText,
        normalizedText: normalized,
        pushToTalk,
        tier: 'deterministic',
        action: 'emergency_stop',
        summary: `一级直控急停：已停止「${detail.project.name}」在途任务并保留 Worktree 现场。`,
      });
      return { log, snapshot: this.getSnapshot() };
    }

    if (/(?:恢复执行|继续执行|恢复任务|继续跑)/u.test(normalized)) {
      const pid = this.resolveTargetProjectId();
      if (!pid) throw new VoiceLiveAddonError(400, '当前没有可恢复的项目');
      const detail = this.director.getProjectDetail(pid);
      if (detail.latestRun && (detail.latestRun.status === 'interrupted' || detail.latestRun.status === 'needs_intervention')) {
        await this.director.resumeRun(detail.latestRun.id);
        this.enqueueTts('private_headset', `已为「${detail.project.name}」创建新尝试从中断处继续执行。`, 'deterministic');
        const log = this.pushLog({
          rawText,
          normalizedText: normalized,
          pushToTalk,
          tier: 'deterministic',
          action: 'resume_run',
          summary: `一级直控恢复：已恢复「${detail.project.name}」。`,
        });
        return { log, snapshot: this.getSnapshot() };
      }
      const log = this.pushLog({
        rawText,
        normalizedText: normalized,
        pushToTalk,
        tier: 'deterministic',
        action: 'resume_run',
        summary: `项目「${detail.project.name}」当前无需恢复（状态：${detail.latestRun?.status ?? 'ready'}）。`,
      });
      return { log, snapshot: this.getSnapshot() };
    }

    if (/(?:镜头|场景|画面)/u.test(normalized) && /(?:切到|切换|换到|打开)/u.test(normalized)) {
      const obs = await this.switchScene(normalized);
      const sceneLabel = DEFAULT_SCENES.find(s => s.id === obs.activeSceneId)?.label ?? obs.activeSceneId;
      this.enqueueTts('private_headset', `已切换直播画面：${sceneLabel}。`, 'deterministic');
      const log = this.pushLog({
        rawText,
        normalizedText: normalized,
        pushToTalk,
        tier: 'deterministic',
        action: 'switch_scene',
        summary: obs.lastSwitchNote,
      });
      return { log, snapshot: this.getSnapshot() };
    }

    const switchProjMatch = /(?:切到|切换到|换到)\s*(.+?)\s*(?:项目)?$/u.exec(normalized);
    if (switchProjMatch?.[1]) {
      const targetQuery = switchProjMatch[1].trim().toLowerCase();
      const matchedProj = this.director
        .listProjects()
        .find(p => p.name.toLowerCase().includes(targetQuery) || p.id.toLowerCase() === targetQuery);
      if (matchedProj) {
        this.activeProjectId = matchedProj.id;
        this.saveState();
        this.enqueueTts('private_headset', `已切换当前指挥项目为「${matchedProj.name}」。`, 'deterministic');
        const log = this.pushLog({
          rawText,
          normalizedText: normalized,
          pushToTalk,
          tier: 'deterministic',
          action: 'switch_project',
          summary: `一级直控切项目：已切到「${matchedProj.name}」。`,
        });
        return { log, snapshot: this.getSnapshot() };
      }
    }

    if (/(?:播报进度|汇报进度|当前进度|做到哪)/u.test(normalized)) {
      const pub = this.getPublicStageSnapshot();
      const summaryText = `当前项目「${pub.projectName}」，流程「${pub.flowTitle}」处于 ${pub.runStatus} 状态，共 ${String(pub.nodes.length)} 个节点。`;
      this.enqueueTts('private_headset', summaryText, 'deterministic');
      if (this.voice.autoReadPublicProgress) {
        this.enqueueTts('public_broadcast', summaryText, 'deterministic');
      }
      const log = this.pushLog({
        rawText,
        normalizedText: normalized,
        pushToTalk,
        tier: 'deterministic',
        action: 'report_progress',
        summary: summaryText,
      });
      return { log, snapshot: this.getSnapshot() };
    }

    // Tier 2: Complex command forwarded to 0号员工 or 项目主 Agent
    if (/(?:0号员工|零号员工|招个?人|新建岗位|建个岗位|岗位查重)/u.test(normalized)) {
      const check = this.director.checkBeforeHiringAgent({
        name: normalized.slice(0, 20),
        category: 'design',
        summary: normalized,
      });
      const reply = `已转交 0 号员工完成市场查重：发现 ${String(check.duplicateCandidates.length)} 个相似岗位，匹配本机技能 ${String(check.matchedLocalSkills.length)} 个。`;
      this.enqueueTts('private_headset', reply, 'agent-builder');
      const log = this.pushLog({
        rawText,
        normalizedText: normalized,
        pushToTalk,
        tier: 'lead_forward',
        action: 'forward_agent_builder',
        summary: reply,
      });
      return { log, snapshot: this.getSnapshot() };
    }

    const targetPid = this.resolveTargetProjectId();
    if (!targetPid) {
      throw new VoiceLiveAddonError(400, '尚未绑定项目，请先在工作区开启一个项目流程');
    }
    try {
      const flowRes = await this.director.generateFlowFromPrompt(targetPid, {
        prompt: normalized,
        mode: 'replace',
      });
      this.enqueueTts('private_headset', `主 Agent 已更新流程图：${flowRes.rationale}`, 'project-lead');
      if (this.voice.autoReadPublicProgress) {
        this.enqueueTts('public_broadcast', `主 Agent 已根据最新目标调整研发流程方案。`, 'project-lead');
      }
      const log = this.pushLog({
        rawText,
        normalizedText: normalized,
        pushToTalk,
        tier: 'lead_forward',
        action: 'forward_lead',
        summary: flowRes.rationale,
      });
      return { log, snapshot: this.getSnapshot() };
    } catch (err) {
      if (err instanceof DirectorError && err.status === 409) {
        const msg = '当前项目正在运行，无法直接覆盖现有 Flow；如需并行方案请先急停或改为新建 Flow。';
        this.enqueueTts('private_headset', msg, 'project-lead');
        const log = this.pushLog({
          rawText,
          normalizedText: normalized,
          pushToTalk,
          tier: 'lead_forward',
          action: 'forward_lead',
          summary: msg,
        });
        return { log, snapshot: this.getSnapshot() };
      }
      throw err;
    }
  }

  ingestDanmaku(input: { nickname: string; text: string }): DanmakuSuggestionDraft {
    const nickname = input.nickname.trim().slice(0, 40) || '观众';
    const rawText = input.text.trim().slice(0, 400);
    if (!rawText) {
      throw new VoiceLiveAddonError(400, '弹幕内容不能为空');
    }
    const sanitizedText = sanitizePublicBroadcastText(rawText) || rawText;
    const wrapped = wrapUntrustedContent(`danmaku:${nickname}`, rawText);
    const item: DanmakuSuggestionDraft = {
      id: `dmk-${randomUUID().slice(0, 8)}`,
      nickname,
      rawText,
      sanitizedText,
      wrappedUntrusted: wrapped.text,
      injectionFlagged: wrapped.flagged,
      injectionSignals: wrapped.signals,
      kind: classifySuggestionText(rawText),
      status: 'pending',
      createdAt: this.now(),
    };
    this.suggestionDrafts = [item, ...this.suggestionDrafts].slice(0, 80);
    return item;
  }

  async adoptSuggestionDraft(
    draftId: string,
    opts: { projectId?: string; confirmFlagged?: boolean } = {},
  ): Promise<Phase4AddonSnapshot> {
    const draft = this.suggestionDrafts.find(d => d.id === draftId);
    if (!draft) {
      throw new VoiceLiveAddonError(404, `未找到弹幕建议草稿: ${draftId}`);
    }
    if (draft.injectionFlagged && !opts.confirmFlagged) {
      throw new VoiceLiveAddonError(
        409,
        `该弹幕命中提示词注入风险（${draft.injectionSignals.join(', ')}），必须人工二次确认后才可采纳`,
      );
    }
    const pid = opts.projectId?.trim() || this.resolveTargetProjectId();
    if (!pid) {
      throw new VoiceLiveAddonError(400, '请先绑定目标项目再采纳建议');
    }

    const flowRes = await this.director.generateFlowFromPrompt(pid, {
      prompt: `在最后增加观众采纳功能：${draft.sanitizedText}`,
      mode: 'replace',
    });
    draft.status = 'adopted_to_lead';
    draft.adoptedProjectId = pid;
    this.enqueueTts('private_headset', `已人工采纳「${draft.nickname}」的建议并交由主 Agent 改图：${flowRes.rationale}`, 'danmaku-adopt');
    return this.getSnapshot();
  }

  dismissSuggestionDraft(draftId: string): Phase4AddonSnapshot {
    const draft = this.suggestionDrafts.find(d => d.id === draftId);
    if (!draft) {
      throw new VoiceLiveAddonError(404, `未找到弹幕建议草稿: ${draftId}`);
    }
    draft.status = 'dismissed';
    return this.getSnapshot();
  }
}
