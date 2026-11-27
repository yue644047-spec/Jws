export type LocalDate = { year: number; month: number; day: number; hour: number; minute: number; second: number };
export function localParts(timestamp: number, timeZone: string): LocalDate {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).formatToParts(timestamp);
  const values = Object.fromEntries(parts.filter(part => part.type !== 'literal').map(part => [part.type, Number(part.value)]));
  return values as LocalDate;
}
export function localEpoch(parts: Omit<LocalDate, 'second'> & { second?: number }, timeZone: string): number {
  const date = new Date(Date.UTC(parts.year, parts.month - 1, parts.day));
  if (parts.year < 1970 || parts.year > 9999 || parts.month < 1 || parts.month > 12 || parts.day < 1 ||
      date.getUTCMonth() + 1 !== parts.month || date.getUTCDate() !== parts.day ||
      parts.hour < 0 || parts.hour > 23 || parts.minute < 0 || parts.minute > 59 ||
      (parts.second ?? 0) < 0 || (parts.second ?? 0) > 59) throw new Error('日期或时间无效');
  const desired = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second ?? 0);
  let result = desired;
  for (let i = 0; i < 3; i++) {
    const actual = localParts(result, timeZone);
    const represented = Date.UTC(actual.year, actual.month - 1, actual.day, actual.hour, actual.minute, actual.second);
    const difference = desired - represented;
    if (difference === 0) return result;
    result += difference;
  }
  throw new Error('该本地时间不存在，请选择其他时间');
}
export function dayKey(timestamp: number, timeZone: string): string {
  const p = localParts(timestamp, timeZone);
  return `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
}
function shiftDate(parts: LocalDate, days: number): LocalDate {
  const date = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + days));
  return { ...parts, year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate() };
}
const digits: Record<string, number> = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
function number(value: string): number {
  if (/^\d+$/.test(value)) return Number(value);
  if (value.includes('十')) { const [a, b] = value.split('十'); return (a ? digits[a] ?? NaN : 1) * 10 + (b ? digits[b] ?? NaN : 0); }
  return digits[value] ?? NaN;
}

/** Relative dates are anchored to the message time, never to a later retry time. */
export function parseDeadline(text: string, anchor: number, timeZone: string, reminderHour = 18): {
  dueAt: number | null; remindAt: number | null; precision: 'minute' | 'day' | 'none'; ambiguous: boolean;
} {
  let p = localParts(anchor, timeZone);
  let dateFound = false;
  let ambiguous = false;
  const full = text.match(/(20\d{2})[年\-/](\d{1,2})[月\-/](\d{1,2})日?/);
  const short = text.match(/(?<!\d)(\d{1,2})月(\d{1,2})[日号]?/);
  const weekday = text.match(/(下周|本周|这周|周|星期)([一二三四五六日天])/);
  if (full) { p = { ...p, year: Number(full[1]), month: Number(full[2]), day: Number(full[3]) }; dateFound = true; }
  else if (short) { p = { ...p, month: Number(short[1]), day: Number(short[2]) }; dateFound = true; }
  else if (/后天/.test(text)) { p = shiftDate(p, 2); dateFound = true; }
  else if (/明天|明早|明晚/.test(text)) { p = shiftDate(p, 1); dateFound = true; }
  else if (/今天|今晚|今早/.test(text)) dateFound = true;
  else if (weekday) {
    const target = '一二三四五六日'.indexOf(weekday[2] === '天' ? '日' : weekday[2]);
    const current = (new Date(Date.UTC(p.year, p.month - 1, p.day)).getUTCDay() + 6) % 7;
    let offset = target - current;
    if (weekday[1] === '下周') offset += 7;
    else if (weekday[1] === '周' || weekday[1] === '星期') { if (offset < 0) offset += 7; }
    p = shiftDate(p, offset); dateFound = true;
  }
  const date = new Date(Date.UTC(p.year, p.month - 1, p.day));
  if (p.month < 1 || p.month > 12 || date.getUTCMonth() + 1 !== p.month || date.getUTCDate() !== p.day) {
    return { dueAt: null, remindAt: null, precision: 'none', ambiguous: true };
  }
  if (short && !full && Date.UTC(p.year, p.month - 1, p.day, 23, 59) < Date.UTC(localParts(anchor, timeZone).year,
      localParts(anchor, timeZone).month - 1, localParts(anchor, timeZone).day)) ambiguous = true;
  const clock = text.match(/(?:(上午|下午|晚上|早上|中午|凌晨|今晚|明晚|明早)\s*)?([零〇一二两三四五六七八九十\d]{1,3})\s*(?:点|时|[:：])\s*(?:(半)|([零〇一二两三四五六七八九十\d]{1,3})(?:分)?)?/);
  if (clock) {
    let hour = number(clock[2]);
    const minute = clock[3] ? 30 : clock[4] ? number(clock[4]) : 0;
    if (/下午|晚上|中午|今晚|明晚/.test(clock[1] ?? '') && hour < 12) hour += 12;
    if (/凌晨/.test(clock[1] ?? '') && hour === 12) hour = 0;
    if (!clock[1] && hour >= 1 && hour <= 6) ambiguous = true;
    if (hour > 23 || minute > 59 || !Number.isFinite(hour + minute)) return { dueAt: null, remindAt: null, precision: 'none', ambiguous: true };
    if (ambiguous) return { dueAt: null, remindAt: null, precision: 'none', ambiguous: true };
    p = { ...p, hour, minute, second: 0 };
    const dueAt = localEpoch(p, timeZone);
    return { dueAt, remindAt: dueAt - 30 * 60000, precision: 'minute', ambiguous };
  }
  if (dateFound) {
    if (ambiguous) return { dueAt: null, remindAt: null, precision: 'none', ambiguous: true };
    return { dueAt: localEpoch({ ...p, hour: 23, minute: 59, second: 0 }, timeZone),
      remindAt: localEpoch({ ...p, hour: reminderHour, minute: 0, second: 0 }, timeZone), precision: 'day', ambiguous };
  }
  return { dueAt: null, remindAt: null, precision: 'none', ambiguous: /稍后|晚点|有空|近期|尽快|下次/.test(text) };
}
export function isQuiet(timestamp: number, timeZone: string, quietHours: number[]): boolean {
  if (quietHours.length !== 2 || quietHours[0] === quietHours[1]) return false;
  const hour = localParts(timestamp, timeZone).hour;
  return quietHours[0] < quietHours[1] ? hour >= quietHours[0] && hour < quietHours[1] : hour >= quietHours[0] || hour < quietHours[1];
}
export function nextMorning(timestamp: number, timeZone: string, hour = 9): number {
  const p = shiftDate(localParts(timestamp, timeZone), 1);
  return localEpoch({ ...p, hour, minute: 0, second: 0 }, timeZone);
}
export function displayTime(timestamp: number, timeZone: string): string {
  return new Intl.DateTimeFormat('zh-CN', { timeZone, month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(timestamp);
}
