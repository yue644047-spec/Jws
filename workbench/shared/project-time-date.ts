const formatter = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
export function formatProjectTimeInput(epoch: number): string {
  const parts = Object.fromEntries(formatter.formatToParts(epoch).map(part => [part.type, part.value]));
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}.${String(((epoch % 1000) + 1000) % 1000).padStart(3, '0')}`;
}
export function parseProjectTimeInput(value: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?$/u.exec(value);
  if (!match) return null;
  const [year, month, day, hour, minute, second] = [match[1], match[2], match[3], match[4], match[5], match[6] ?? '00'].map(Number);
  const ms = Number((match[7] ?? '').padEnd(3, '0')); const wanted = Date.UTC(year!, month! - 1, day, hour, minute, second, ms);
  const target = `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6] ?? '00'}.${String(ms).padStart(3, '0')}`;
  let guess = wanted - 8 * 3600000;
  try {
    for (let i = 0; i < 4; i++) { const displayed = formatProjectTimeInput(guess); if (displayed === target) break; guess += wanted - Date.parse(displayed + 'Z'); }
    if (formatProjectTimeInput(guess) !== target || formatProjectTimeInput(guess - 3600000) === target || formatProjectTimeInput(guess + 3600000) === target) return null;
    return guess;
  } catch { return null; }
}
