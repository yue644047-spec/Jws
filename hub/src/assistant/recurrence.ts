import { localEpoch, localParts } from './time.ts';
import type { RecurrenceRule, RecurrenceSeries } from './types.ts';

export function parseRecurrence(input: unknown): RecurrenceRule | null {
  if (input === undefined || input === null) return null;
  if (typeof input !== 'object' || Array.isArray(input)) throw new Error('周期规则无效');
  const value = input as Record<string, unknown>;
  if (value.frequency !== 'daily' && value.frequency !== 'weekly' && value.frequency !== 'monthly') throw new Error('周期仅支持按天、周或月重复');
  const interval = value.interval ?? 1;
  const limit = { daily: 365, weekly: 52, monthly: 120 }[value.frequency];
  if (typeof interval !== 'number' || !Number.isSafeInteger(interval) || interval < 1 || interval > limit) throw new Error(`周期间隔需为 1–${limit} 的整数`);
  return { frequency: value.frequency, interval };
}

/** 从原始当地日期计算，月末收缩不改变下一月的日期锚点。 */
export function occurrenceAt(series: RecurrenceSeries, index: number): number {
  if (!Number.isSafeInteger(index) || index < 0) throw new Error('周期序号无效');
  const anchor = localParts(series.anchorAt, series.timeZone);
  let date: Date;
  if (series.frequency === 'monthly') {
    date = new Date(Date.UTC(anchor.year, anchor.month - 1 + index * series.interval, 1));
    const lastDay = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
    date.setUTCDate(Math.min(anchor.day, lastDay));
  } else {
    date = new Date(Date.UTC(anchor.year, anchor.month - 1, anchor.day + index * series.interval * (series.frequency === 'weekly' ? 7 : 1)));
  }
  if (!Number.isFinite(date.getTime()) || date.getUTCFullYear() > 9999) throw new RangeError('周期日期超出支持范围');
  return localEpoch({ ...anchor, year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate() }, series.timeZone);
}

/** 只产生一个未来实例；过期周期和夏令时中不存在的当地时刻均跳过。 */
export function nextOccurrence(series: RecurrenceSeries, completedIndex: number, now: number): { index: number; dueAt: number; skipped: number } {
  const anchor = localParts(series.anchorAt, series.timeZone);
  const current = localParts(now, series.timeZone);
  const elapsed = series.frequency === 'monthly'
    ? ((current.year - anchor.year) * 12 + current.month - anchor.month) / series.interval
    : (Date.UTC(current.year, current.month - 1, current.day) - Date.UTC(anchor.year, anchor.month - 1, anchor.day)) /
      (86400000 * series.interval * (series.frequency === 'weekly' ? 7 : 1));
  let index = Math.max(completedIndex + 1, Math.floor(elapsed));
  for (let attempts = 0; attempts < 370; attempts++, index++) {
    try {
      const dueAt = occurrenceAt(series, index);
      if (dueAt > now) return { index, dueAt, skipped: index - completedIndex - 1 };
    } catch (error) {
      if (error instanceof RangeError) throw error;
      // 当地时刻因夏令时不存在，该期不补造一个不同的提醒时刻。
    }
  }
  throw new Error('无法安排下一周期，请检查时区和周期规则');
}

export function recurrenceLabel(rule: RecurrenceRule): string {
  return `每 ${rule.interval} ${ { daily: '天', weekly: '周', monthly: '月' }[rule.frequency]}`;
}
