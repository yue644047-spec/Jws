import type { BrainCitation } from '../brain/types.ts';

export type TaskStatus = 'open' | 'review' | 'waiting' | 'done' | 'cancelled';
export type TaskKind = 'commitment' | 'request' | 'meeting' | 'pickup' | 'todo';
export type RecurrenceRule = { frequency: 'daily' | 'weekly' | 'monthly'; interval: number };
export type RecurrenceSeries = RecurrenceRule & {
  id: string; anchorAt: number; timeZone: string; duePrecision: 'minute' | 'day'; reminderOffsetMs: number; createdAt: number; stoppedAt: number | null;
};
export type FollowUp = { waitingFor: string; waitingOn: string; nextCheckAt: number | null };
export type SourceEvidence = { itemId: string; quote: string; createdAt: number };
export type Preparation = {
  createdAt: number; draft: string; nextSteps: string[];
  editedAt?: number;
  notice?: string;
  citations?: BrainCitation[];
  knowledge?: { state: 'ready' | 'unavailable'; message: string; preparedAt: number };
  materials: { itemId: string; title: string; excerpt: string; reason: string }[];
};
export type Task = {
  id: string; title: string; kind: TaskKind; status: TaskStatus; person: string | null; project: string | null;
  dueAt: number | null; duePrecision: 'minute' | 'day' | 'none'; remindAt: number | null;
  reason: string; evidence: SourceEvidence[]; createdAt: number; updatedAt: number; revision: number;
  completedAt: number | null; lastRemindedAt: number | null; reminderCount: number; preparation: Preparation | null;
  history: Activity[];
  followUp?: FollowUp;
  recurrence?: { seriesId: string; index: number };
};
export type TaskView = Task & { recurrenceSeries?: RecurrenceSeries };
export type TaskCandidate = Pick<Task, 'title' | 'kind' | 'status' | 'person' | 'project' | 'dueAt' | 'duePrecision' | 'remindAt' | 'reason'> & { quote: string };
export type Activity = { id: string; taskId: string | null; type: string; text: string; at: number };
export type Reminder = {
  id: string; taskId: string; day: string; at: number; status: 'dispatching' | 'delivered' | 'failed' | 'uncertain'; error: string;
};
export type AssistantState = {
  version: 1; tasks: Task[]; activity: Activity[]; reminders: Reminder[]; processed: string[];
  brief: { day: string; generatedAt: number } | null;
  /** 稳定指令标识 → 事项 id 的幂等映射；跨天重试必须命中原事项。 */
  commandBindings?: Record<string, string>;
  /** 旧版文件缺省为空；每个系列最多保留一个未结束的实例。 */
  series?: RecurrenceSeries[];
};
export type AssistantOptions = {
  timeZone: string; quietHours: number[]; dailyReminderLimit: number; defaultReminderHour: number;
};
