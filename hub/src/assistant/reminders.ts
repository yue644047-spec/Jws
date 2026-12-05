import { Operations } from '../lifecycle.ts';
import { randomBytes } from 'node:crypto';
import { AssistantService, recordActivity } from './service.ts';
import { dayKey, displayTime, isQuiet, nextMorning } from './time.ts';
import type { Notifier } from './notify.ts';

export class ReminderScheduler {
  private operations = new Operations();
  private busy = false;
  private stopped = false;
  private timer?: ReturnType<typeof setInterval>;
  private assistant: AssistantService;
  private notify: Notifier;
  private enabled: boolean|(()=>boolean);
  lastError = '';
  constructor(assistant: AssistantService, notify: Notifier, enabled: boolean|(()=>boolean)) {
    this.assistant = assistant; this.notify = notify; this.enabled = enabled;
  }
  start(): void {
    if (this.timer) return; this.stopped = false;
    this.timer = setInterval(() => void this.tick().catch(() => { this.lastError = '助手定时检查未完成，任务已保留'; }), 15000);
    this.timer.unref();
  }
  stop(): void { this.stopped = true; if (this.timer) clearInterval(this.timer); this.timer = undefined; }
  async dispose(): Promise<void> { this.stop(); await this.operations.idle(); }
  tick(now = Date.now()): Promise<void> { return this.operations.track(this.run(now)); }
  private async run(now: number): Promise<void> {
    if (this.busy || this.stopped) return;
    this.busy = true;
    try {
      this.assistant.reconcile();
      this.assistant.exportBrief(now);
      const { timeZone, quietHours, dailyReminderLimit } = this.assistant.options;
      if (!(typeof this.enabled==='function'?this.enabled():this.enabled) || isQuiet(now, timeZone, quietHours)) return;
      const day = dayKey(now, timeZone);
      const due = this.assistant.list().filter(task => ['open', 'waiting'].includes(task.status) && task.remindAt !== null && task.remindAt <= now)
        .sort((a, b) => a.remindAt! - b.remindAt!);
      for (const task of due) {
        if (this.stopped) break;
        let snapshot = this.assistant.state.read();
        if (snapshot.reminders.filter(reminder => reminder.day === day).length >= dailyReminderLimit) break;
        const current = snapshot.tasks.find(value => value.id === task.id)!;
        if (!['open', 'waiting'].includes(current.status) || current.remindAt === null || current.remindAt > now) continue;
        const id = randomBytes(10).toString('hex');
        const followup = nextMorning(now, timeZone, Math.max(9, quietHours[1] ?? 8));
        this.assistant.state.change(next => {
          next.reminders.push({ id, taskId: task.id, day, at: now, status: 'dispatching', error: '' });
          const target = next.tasks.find(value => value.id === task.id)!;
          target.remindAt = followup; target.revision++; target.updatedAt = now;
          if (target.status === 'waiting' && target.followUp) target.followUp.nextCheckAt = followup;
          recordActivity(next, target, 'reminder-started', '已到提醒时间，提交已启用的提醒通道', now);
        });
        try {
          await this.notify({ title: 'Jws · ' + task.title,
            text: [task.status === 'waiting' && task.followUp ? `等待${task.followUp.waitingFor}：${task.followUp.waitingOn}` : task.person,
              task.project ? task.project + '项目' : '', task.dueAt ? '截止 ' + displayTime(task.dueAt, timeZone) : '',
              task.preparation ? '相关记录和草稿已备好，打开工作台继续处理。' : '打开工作台继续处理。'].filter(Boolean).join(' · ') });
          this.assistant.state.change(next => {
            next.reminders.find(value => value.id === id)!.status = 'delivered';
            const target = next.tasks.find(value => value.id === task.id)!;
            target.lastRemindedAt = now; target.reminderCount++; target.revision++; target.updatedAt = now;
            recordActivity(next, target, 'reminded', '已提交提醒通道；手机显示与打开以设备回执为准，事情继续跟踪', now);
          });
          this.lastError = '';
        } catch {
          this.assistant.state.change(next => {
            const reminder = next.reminders.find(value => value.id === id)!;
            reminder.status = 'failed'; reminder.error = '电脑系统提醒失败，任务仍可在工作台查看';
            const target = next.tasks.find(value => value.id === task.id)!;
            if (['open', 'waiting'].includes(target.status) && target.remindAt === followup) {
              target.remindAt = next.reminders.filter(value => value.taskId === task.id && value.day === day).length < 3 ? now + 5 * 60000 : followup;
              if (target.status === 'waiting' && target.followUp) target.followUp.nextCheckAt = target.remindAt;
            }
            target.revision++; target.updatedAt = now;
            recordActivity(next, target, 'reminder-failed', reminder.error, now);
          });
          this.lastError = '电脑系统提醒失败，任务仍可在工作台查看';
        }
      }
    } finally { this.busy = false; }
  }
}
