export type TaskStatus = 'open' | 'review' | 'waiting' | 'done' | 'cancelled';
export type TaskKind = 'commitment' | 'request' | 'meeting' | 'pickup' | 'todo';
export type SourceEvidence = { itemId: string; quote: string; createdAt: number };
export type Preparation = {
  createdAt: number; draft: string; nextSteps: string[];
  editedAt?: number;
  notice?: string;
  materials: { itemId: string; title: string; excerpt: string; reason: string }[];
};
export type Task = {
  id: string; title: string; kind: TaskKind; status: TaskStatus; person: string | null; project: string | null;
  dueAt: number | null; duePrecision: 'minute' | 'day' | 'none'; remindAt: number | null;
  reason: string; evidence: SourceEvidence[]; createdAt: number; updatedAt: number; revision: number;
  completedAt: number | null; lastRemindedAt: number | null; reminderCount: number; preparation: Preparation | null;
  history: Activity[];
};
export type TaskCandidate = Pick<Task, 'title' | 'kind' | 'status' | 'person' | 'project' | 'dueAt' | 'duePrecision' | 'remindAt' | 'reason'> & { quote: string };
export type Activity = { id: string; taskId: string | null; type: string; text: string; at: number };
export type Reminder = {
  id: string; taskId: string; day: string; at: number; status: 'dispatching' | 'delivered' | 'failed' | 'uncertain'; error: string;
};
export type AssistantState = {
  version: 1; tasks: Task[]; activity: Activity[]; reminders: Reminder[]; processed: string[];
  brief: { day: string; generatedAt: number } | null;
};
export type AssistantOptions = {
  timeZone: string; quietHours: number[]; dailyReminderLimit: number; defaultReminderHour: number;
};
