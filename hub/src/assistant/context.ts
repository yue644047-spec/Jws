import type { Item } from '../store.ts';
import type { Preparation, Task } from './types.ts';
import { displayTime } from './time.ts';
import { matchingExcerpt } from '../brain/rag.ts';

const ignored = new Set(['今天', '明天', '需要', '准备', '整理', '项目', '给', '我', '你', '的', '了', '是', '在', '发', '发送', '完成', '任务', '资料']);
function words(text: string): string[] {
  const segmenter = new Intl.Segmenter('zh-CN', { granularity: 'word' });
  return [...new Set([...segmenter.segment(text)].filter(part => part.isWordLike && part.segment.length >= 2 && !ignored.has(part.segment))
    .map(part => part.segment.toLowerCase()))];
}
export function prepareContext(task: Task, items: Item[], now: number, timeZone: string): Preparation {
  const terms = words([task.title, task.person, task.project, task.followUp?.waitingFor, task.followUp?.waitingOn].filter(Boolean).join(' '));
  const own = new Set(task.evidence.map(source => source.itemId));
  const related = items.filter(item => !own.has(item.id) && !item.signals?.sensitive && !item.image).map(item => {
    const content = [item.title, item.text, item.ai?.summary].join('\n').toLowerCase();
    const matched = terms.filter(term => content.includes(term));
    const person = task.followUp?.waitingFor ?? task.person;
    const personMatch = Boolean(person && content.includes(person.toLowerCase()));
    const projectMatch = Boolean(task.project && content.includes(task.project.toLowerCase()));
    const explanations = [...new Set([...matched, ...(personMatch ? [person!] : []), ...(projectMatch ? [task.project!] : [])])];
    return { item, matched: explanations, score: matched.length + (personMatch ? 3 : 0) + (projectMatch ? 4 : 0) };
  }).filter(entry => entry.score >= 2).sort((a, b) => b.score - a.score || b.item.receivedAt - a.item.receivedAt).slice(0, 5);
  const materials = related.map(({ item, matched }) => ({ itemId: item.id,
    title: (item.ai?.title || item.title || item.text.split('\n')[0]).slice(0, 100), excerpt: matchingExcerpt(item.text, [task.title, task.person, task.project, task.followUp?.waitingFor, task.followUp?.waitingOn].filter(Boolean).join(' '), 500),
    reason: '关联到：' + matched.slice(0, 4).join('、') }));
  const greeting = task.person ? task.person + '，' : '';
  const deadline = task.dueAt !== null && task.dueAt > now ? displayTime(task.dueAt, timeZone) : null;
  const due = deadline ? (task.duePrecision === 'day' ? deadline.split(' ')[0] : deadline) : null;
  const steps = [materials.length ? '核对已关联的记录和资料是否齐全' : '补齐执行这件事需要的资料或信息',
    task.kind === 'pickup' ? '按来源通知核对取件位置和取件码，完成领取' : '核对草稿与实际进度，再执行发送、交付或约见',
    '办完后标记完成；安排变化时改期或延后提醒'];
  let draft: string;
  if (task.kind === 'pickup') draft = '取件备忘：核对来源通知中的位置和取件码后领取包裹。' + (due ? '计划在' + due + '前处理。' : '具体时间待安排。');
  else if (task.kind === 'meeting') draft = greeting + '已记下“' + task.title + '”的安排。' + (due ? '时间为' + due + '，我会提前准备相关材料。' : '具体时间还需要确认。');
  else draft = greeting + '关于“' + task.title + '”，我正在核对相关资料。' + (due ? '会按约定在' + due + '前处理，内容确认后再发给你。' : '确认材料和进度后，我再向你更新。');
  return { createdAt: now, draft, nextSteps: steps, materials };
}
