import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { BrainLike } from './brain-client.ts';

export interface TunerPolicy {
  id: string;
  domainId: string;
  version: number;
  guidanceAdditions: string[];
  preferredMaxAutoRounds: number;
  status: 'active' | 'rolled_back' | 'superseded';
  locked: boolean;
  reason: string;
  baselineFirstPassRate: number | null;
  createdAt: number;
  rolledBackAt?: number;
  rollbackReason?: string;
}

export interface TunerOutcome {
  id: string;
  at: number;
  domainId: string;
  projectId?: string;
  policyVersion: number;
  passedOnFirstRound: boolean;
  finalPassed: boolean;
  rounds: number;
  userCorrected: boolean;
  userCorrectionNote?: string;
  errorSignature?: string;
  lessonEntryId?: string;
}

export interface TunerState {
  version: 1;
  policies: TunerPolicy[];
  outcomes: TunerOutcome[];
  promotedSignatures: string[];
}

export interface TunerOptions {
  evalWindowSize?: number;
  rollbackDegradationThreshold?: number;
  clock?: () => number;
}

function atomicWriteJson(targetPath: string, data: unknown): void {
  mkdirSync(resolve(targetPath, '..'), { recursive: true });
  const tmp = `${targetPath}.${randomUUID()}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
  renameSync(tmp, targetPath);
}

/**
 * Online Self-Tuner with versioned domain policies, Eval Gate auto-rollback,
 * and automatic cross-project lesson promotion into shared memory.
 */
export class SelfTuner {
  private readonly filePath: string;
  private readonly evalWindowSize: number;
  private readonly rollbackThreshold: number;
  private readonly clock: () => number;
  private readonly brain?: BrainLike;
  private state: TunerState = {
    version: 1,
    policies: [],
    outcomes: [],
    promotedSignatures: [],
  };

  constructor(dataDir: string, brain?: BrainLike, options?: TunerOptions) {
    this.filePath = join(dataDir, 'tuner', 'state.json');
    this.brain = brain;
    this.evalWindowSize = Math.max(2, options?.evalWindowSize ?? 5);
    this.rollbackThreshold = Math.max(0.05, options?.rollbackDegradationThreshold ?? 0.15);
    this.clock = options?.clock ?? Date.now;
    this.load();
  }

  private load(): void {
    if (!existsSync(this.filePath)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, 'utf8')) as Partial<TunerState>;
      if (parsed.version === 1) {
        this.state = {
          version: 1,
          policies: Array.isArray(parsed.policies) ? parsed.policies : [],
          outcomes: Array.isArray(parsed.outcomes) ? parsed.outcomes.slice(-1000) : [],
          promotedSignatures: Array.isArray(parsed.promotedSignatures) ? parsed.promotedSignatures : [],
        };
      }
    } catch { /* keep defaults */ }
  }

  private persist(): void {
    atomicWriteJson(this.filePath, this.state);
  }

  getActivePolicy(domainId: string): TunerPolicy {
    const existing = this.state.policies.find(p => p.domainId === domainId && p.status === 'active');
    if (existing) return structuredClone(existing);
    const initial: TunerPolicy = {
      id: randomUUID(),
      domainId,
      version: 1,
      guidanceAdditions: [],
      preferredMaxAutoRounds: 5,
      status: 'active',
      locked: false,
      reason: '初始默认策略',
      baselineFirstPassRate: null,
      createdAt: this.clock(),
    };
    this.state.policies.push(initial);
    this.persist();
    return structuredClone(initial);
  }

  listPolicies(domainId?: string): TunerPolicy[] {
    const rows = domainId ? this.state.policies.filter(p => p.domainId === domainId) : this.state.policies;
    return structuredClone([...rows].sort((a, b) => b.version - a.version || b.createdAt - a.createdAt));
  }

  getMetrics(domainId: string, policyVersion?: number): {
    samples: number;
    firstPassRate: number;
    finalPassRate: number;
    avgRounds: number;
    correctionRate: number;
  } {
    const rows = this.state.outcomes.filter(
      o => o.domainId === domainId && (policyVersion === undefined || o.policyVersion === policyVersion),
    );
    if (rows.length === 0) {
      return { samples: 0, firstPassRate: 0, finalPassRate: 0, avgRounds: 0, correctionRate: 0 };
    }
    const firstPass = rows.filter(r => r.passedOnFirstRound).length;
    const finalPass = rows.filter(r => r.finalPassed).length;
    const corrected = rows.filter(r => r.userCorrected).length;
    const totalRounds = rows.reduce((sum, r) => sum + r.rounds, 0);
    return {
      samples: rows.length,
      firstPassRate: Math.round((firstPass / rows.length) * 1000) / 1000,
      finalPassRate: Math.round((finalPass / rows.length) * 1000) / 1000,
      avgRounds: Math.round((totalRounds / rows.length) * 100) / 100,
      correctionRate: Math.round((corrected / rows.length) * 1000) / 1000,
    };
  }

  /**
   * Create a new versioned policy for a domain, recording current metrics as baseline for Eval Gate.
   */
  proposePolicy(input: {
    domainId: string;
    guidanceAddition?: string;
    preferredMaxAutoRounds?: number;
    reason: string;
    locked?: boolean;
  }): TunerPolicy {
    const current = this.getActivePolicy(input.domainId);
    const currentMetrics = this.getMetrics(input.domainId, current.version);

    const activeRef = this.state.policies.find(p => p.id === current.id);
    if (activeRef) activeRef.status = 'superseded';

    const additions = [...current.guidanceAdditions];
    const note = input.guidanceAddition?.trim();
    if (note && !additions.includes(note)) {
      additions.push(note);
    }

    const next: TunerPolicy = {
      id: randomUUID(),
      domainId: input.domainId,
      version: current.version + 1,
      guidanceAdditions: additions.slice(-12),
      preferredMaxAutoRounds: input.preferredMaxAutoRounds ?? current.preferredMaxAutoRounds,
      status: 'active',
      locked: input.locked ?? false,
      reason: input.reason.trim() || '在线微调策略更新',
      baselineFirstPassRate: currentMetrics.samples > 0 ? currentMetrics.firstPassRate : current.baselineFirstPassRate,
      createdAt: this.clock(),
    };
    this.state.policies.push(next);
    this.persist();
    return structuredClone(next);
  }

  rollbackPolicy(domainId: string, reason = '人工触发回滚'): TunerPolicy | null {
    const active = this.state.policies.find(p => p.domainId === domainId && p.status === 'active');
    if (!active || active.version <= 1) return null;

    const prev = [...this.state.policies]
      .filter(p => p.domainId === domainId && p.version < active.version && p.status === 'superseded')
      .sort((a, b) => b.version - a.version)[0];
    if (!prev) return null;

    active.status = 'rolled_back';
    active.rolledBackAt = this.clock();
    active.rollbackReason = reason;
    prev.status = 'active';
    this.persist();
    return structuredClone(prev);
  }

  /**
   * Record a task outcome, absorb explicit user correction into brain + policy,
   * auto-promote recurring cross-project lessons, and evaluate Eval Gate for auto-rollback.
   */
  async recordOutcome(input: Omit<TunerOutcome, 'id' | 'at' | 'policyVersion'>): Promise<{
    outcome: TunerOutcome;
    rolledBackToVersion: number | null;
    promotedToGlobal: boolean;
  }> {
    const active = this.getActivePolicy(input.domainId);
    const outcome: TunerOutcome = {
      id: randomUUID(),
      at: this.clock(),
      policyVersion: active.version,
      ...input,
    };
    this.state.outcomes.push(outcome);
    if (this.state.outcomes.length > 1000) {
      this.state.outcomes.splice(0, this.state.outcomes.length - 1000);
    }

    // 1. Absorb explicit user correction as preference & policy addition
    if (input.userCorrected && input.userCorrectionNote?.trim()) {
      const note = input.userCorrectionNote.trim();
      if (this.brain) {
        await this.brain.remember({
          scopeType: 'domain',
          scopeId: input.domainId,
          kind: 'preference',
          title: `用户纠正偏好 (${input.domainId})`,
          content: note,
          tags: ['user-correction', input.domainId],
          confidence: 0.9,
        });
      }
      this.proposePolicy({
        domainId: input.domainId,
        guidanceAddition: note,
        reason: '吸收用户显式纠正反馈',
      });
    }

    // 2. Cross-project recurring error -> auto-promote lesson into global shared memory
    let promotedToGlobal = false;
    if (
      this.brain &&
      input.errorSignature &&
      input.lessonEntryId &&
      !this.state.promotedSignatures.includes(input.errorSignature)
    ) {
      const distinctProjects = new Set(
        this.state.outcomes
          .filter(o => o.errorSignature === input.errorSignature && o.projectId)
          .map(o => o.projectId!),
      );
      if (distinctProjects.size >= 2) {
        try {
          await this.brain.promoteLesson(input.lessonEntryId, 'global');
          this.state.promotedSignatures.push(input.errorSignature);
          promotedToGlobal = true;
        } catch { /* ignore if lesson entry missing */ }
      }
    }

    // 3. Eval Gate: check whether active tuned policy degraded performance
    let rolledBackToVersion: number | null = null;
    const latestActive = this.getActivePolicy(input.domainId);
    if (
      !latestActive.locked &&
      latestActive.version > 1 &&
      latestActive.baselineFirstPassRate !== null
    ) {
      const windowMetrics = this.getMetrics(input.domainId, latestActive.version);
      if (
        windowMetrics.samples >= this.evalWindowSize &&
        windowMetrics.firstPassRate < latestActive.baselineFirstPassRate - this.rollbackThreshold
      ) {
        const restored = this.rollbackPolicy(
          input.domainId,
          `Eval Gate 自动回滚：v${latestActive.version} 一次通过�?${windowMetrics.firstPassRate} 低于基线 ${latestActive.baselineFirstPassRate}`,
        );
        if (restored) rolledBackToVersion = restored.version;
      }
    }

    this.persist();
    return { outcome, rolledBackToVersion, promotedToGlobal };
  }

  formatGuidanceForPrompt(domainId: string): string {
    const active = this.getActivePolicy(domainId);
    if (active.guidanceAdditions.length === 0) return '';
    return [
      `【在线微调偏好与策略 (domain:${domainId} v${active.version})】`,
      ...active.guidanceAdditions.map(item => `- ${item}`),
    ].join('\n');
  }
}
