import type { Item } from '../store.ts';
import type { AssistantOptions, TaskCandidate } from './types.ts';
import { parseDeadline } from './time.ts';

export function personIn(text: string, title = ''): string | null {
  const named = text.match(/(?:答应|承诺|给|向|和|与|联系|回复|提醒)\s*([\p{Script=Han}]{1,5}?(?:经理|老师|先生|女士|同学|总|工))(?=今天|明天|后天|下周|周|在|于|前|[，,。\s\d]|发|送|交|整理|准备|讨论|开会|$)/u);
  if (named) return named[1];
  const short = text.match(/(?:答应|承诺)\s*([\p{Script=Han}]{2,4}?)(?=今天|明天|后天|下周|周|在|于|[\d\s])/u);
  if (short) return short[1];
  return /^[\p{Script=Han}]{1,5}(?:经理|老师|先生|女士|总|工)$/u.test(title) ? title : null;
}
export function projectIn(text: string): string | null {
  const match = text.match(/(?:关于|整理|准备|讨论|推进|跟进|处理|发送|发|给|为|^|[，。\s])([^\s，。,:：;；的]{2,10})项目/u);
  return match ? match[1].replace(/^(?:今天|明天|后天)/, '') : null;
}
function taskTitle(text: string, person: string | null): string {
  let title = text.replace(/^(?:我)?(?:答应|承诺|约好)(?:给|与|和)?\s*/, '');
  if (person && title.startsWith(person)) title = title.slice(person.length);
  title = title.replace(/^(?:提醒我|记得|待办[：:]?|TODO[：:]?|请你|请|麻烦你|麻烦|帮我|我需要|我准备|我要|我会|我得)\s*/i, '')
    .replace(/20\d{2}[年\-/]\d{1,2}[月\-/]\d{1,2}日?/g, '')
    .replace(/\d{1,2}月\d{1,2}[日号]?/g, '')
    .replace(/(?:下周|本周|这周|周|星期)[一二三四五六日天]/g, '')
    .replace(/今天|明天|后天|今晚|明晚|今早|明早/g, '')
    .replace(/(?:上午|下午|晚上|早上|中午|凌晨)?\s*[零〇一二两三四五六七八九十\d]{1,3}\s*(?:点|时|[:：])\s*(?:半|[零〇一二两三四五六七八九十\d]{1,3}分?)?(?:之前|以前|前|后)?/g, '')
    .replace(/^(?:在|于|前|之前|以前|内)\s*/, '').replace(/[。！!]+$/, '').trim();
  return (title || text).slice(0, 100);
}

export function inferTasks(item: Item, options: AssistantOptions, now: number): TaskCandidate[] {
  if (item.kind === 'image' || item.signals?.sensitive) return [];
  const text = item.text.trim();
  if (!text) return [];
  const sentences = item.signals?.pickupCode ? [text] : text.split(/[\n。；;！!]/).map(part => part.trim()).filter(Boolean).slice(0, 30);
  const result: TaskCandidate[] = [];
  for (const sentence of sentences) {
    if (/已完成|已经完成|已发送|已经发出|已取件|已经取走|已取消|不用|不需要|不要|别提醒|我不会/.test(sentence)) continue;
    const pickup = Boolean(item.signals?.pickupCode) && /取件|取货|提货|包裹|快递/.test(sentence);
    const promise = /(?:我)?(?:答应|承诺|约好)/.test(sentence);
    const selfTask = /^(?:提醒我|记得|待办|TODO|我需要|我准备|我要|我会|我得)/i.test(sentence);
    const request = /请你|麻烦你|麻烦|帮我|记得|请(?:在|于|把|给|将|准备|发|交|处理|确认|完成)/.test(sentence);
    const meeting = /开会|会议|面试|讨论|见面/.test(sentence) && /今天|明天|后天|周|星期|\d{1,2}月|[\d一二三四五六七八九十]+点/.test(sentence);
    if (!pickup && !promise && !selfTask && !request && !meeting) continue;
    const deadline = parseDeadline(sentence, item.createdAt, options.timeZone, options.defaultReminderHour);
    const uncertain = /如果|假如|要不要|是否|能否|[?？]/.test(sentence) || deadline.ambiguous ||
      (item.kind === 'notification' && promise && !request) || now - item.createdAt > 2 * 86400000;
    const person = pickup ? null : personIn(sentence, item.title);
    const project = projectIn(sentence);
    result.push({ title: pickup ? '领取快递包裹' : taskTitle(sentence, person),
      kind: pickup ? 'pickup' : promise ? 'commitment' : meeting ? 'meeting' : request ? 'request' : 'todo',
      person, project, status: uncertain ? 'review' : 'open', dueAt: deadline.dueAt, duePrecision: deadline.precision,
      remindAt: deadline.remindAt === null ? null : Math.max(deadline.remindAt, item.receivedAt),
      quote: sentence.slice(0, 800),
      reason: uncertain ? '责任人、时间或来源有歧义，需确认后安排提醒' :
        pickup ? '来源信息含取件码，可跟踪到领取完成' : promise ? '来源中有明确的承诺表达' :
          meeting ? '来源中包含会议或约见时间' : '来源中有明确的待办或请求' });
    if (result.length === 5) break;
  }
  return result;
}

/** Model actions are suggestions with a source, never autonomous execution authority. */
export function inferModelTasks(item: Item, options: AssistantOptions): TaskCandidate[] {
  if (item.signals?.sensitive || !item.ai?.actions?.length) return [];
  return item.ai.actions.filter(action => action.length > 3 && action.length <= 100).slice(0, 3).map(action => {
    const deadline = parseDeadline(item.text, item.createdAt, options.timeZone, options.defaultReminderHour);
    return { title: action, kind: 'todo', status: 'review', person: personIn(item.text, item.title), project: projectIn(item.text),
      dueAt: deadline.dueAt, duePrecision: deadline.precision, remindAt: deadline.remindAt,
      quote: item.text.slice(0, 800), reason: '本地模型提出的下一步建议，需要确认后纳入执行清单' };
  });
}
