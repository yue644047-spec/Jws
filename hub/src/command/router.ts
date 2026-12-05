import { createHash, randomUUID } from 'node:crypto';
import type { KnowledgeBrainService } from '../brain/service.ts';
import type { AssistantService } from '../assistant/service.ts';
import type { WorkService } from '../runtime/service.ts';
import { parseDeadline } from '../assistant/time.ts';

export type CommandDevice = 'desktop' | 'web' | 'android' | 'harmonyos';
export type CommandModality = 'voice' | 'gesture' | 'hotkey' | 'text';

export interface UnifiedCommandRequest {
  clientId?: string;
  device: CommandDevice;
  modality: CommandModality;
  text: string;
  activeContext?: {
    projectId?: string;
    domainId?: string;
    clipboard?: string;
    recentItemIds?: string[];
  };
}

export interface UnifiedCommandResponse {
  id: string;
  intent: 'recall' | 'ops_task' | 'work_dispatch' | 'studio_pipeline';
  domains: string[];
  summary: string;
  data: Record<string, unknown>;
  at: number;
}

const QUERY_PATTERN = /^(?:查一下|查询|问一下|回忆|之前|上次|什么是|有哪些|怎么|为什么|帮我查|找一下|回顾)/u;
const OPS_PATTERN = /(?:提醒我|待办|日程|安排会议|取件|发给|明天|明早|后天|下周|别忘了|记得)/u;
const CODE_OR_DOC_PATTERN = /(?:代码|接口|修复|重构|bug|测试|开发|文档|方案|标书|报告|周报|word|excel|脚本|纪要|表格)/iu;

export async function handleUnifiedCommand(
  req: UnifiedCommandRequest,
  deps: {
    brain: KnowledgeBrainService;
    assistant: AssistantService;
    work: WorkService;
    clock?: () => number;
  },
): Promise<UnifiedCommandResponse> {
  const now = (deps.clock ?? Date.now)();
  const text = req.text.trim();
  if (!text) throw new Error('指令内容不能为空');

  const stats = await deps.brain.stats().catch(() => null);
  const mentionedProjects = (stats?.projects ?? []).filter(p => text.toLowerCase().includes(p.toLowerCase()));
  const projectId = req.activeContext?.projectId?.trim() || mentionedProjects[0] || undefined;
  const crossProjects = mentionedProjects.filter(p => p !== projectId);
  const domainId = req.activeContext?.domainId?.trim() || undefined;
  const id = req.clientId?.trim() || randomUUID();

  // Record voice/hotkey command into brain as episode when substantial
  const isQuery = QUERY_PATTERN.test(text) || /[？?]$/u.test(text);
  const hasOps = OPS_PATTERN.test(text);
  const hasCodeOrDoc = CODE_OR_DOC_PATTERN.test(text);

  if (isQuery && !hasOps && !hasCodeOrDoc) {
    const recalled = await deps.brain.recall({
      query: text,
      projectId,
      domainId,
      crossProjects: crossProjects.length > 0 ? crossProjects : undefined,
      graphHops: 1,
      tokenBudget: 1600,
    });
    const hitCount = recalled.global.length + recalled.domain.length + recalled.project.length;
    return {
      id,
      intent: 'recall',
      domains: [domainId ?? 'global'],
      summary: hitCount > 0
        ? `已从知识大脑召回 ${hitCount} 条相关记录`
        : '知识大脑中暂未找到直接匹配的记录',
      data: {
        device: req.device,
        modality: req.modality,
        recall: recalled,
      },
      at: now,
    };
  }

  if (hasOps && !hasCodeOrDoc) {
    // 复用统一时间解析：相对日期以指令来源时间为基准，明确时刻保持分钟精度，
    // 仅日期保持日期精度，含糊时刻（如“明天三点”）进入待确认而不是臆测具体时刻。
    const timeZone = deps.assistant.options.timeZone;
    const parsed = parseDeadline(text, now, timeZone, deps.assistant.options.defaultReminderHour);
    if (parsed.ambiguous || parsed.dueAt === null) {
      return {
        id,
        intent: 'ops_task',
        domains: ['ops'],
        summary: '事项时间不够明确，已进入待确认，请补充具体日期与时刻',
        data: {
          needsConfirmation: true,
          reason: parsed.ambiguous ? '时间表述含糊，无法确定具体时刻' : '未识别到可用的时间表述',
          text,
          timeZone,
        },
        at: now,
      };
    }
    const dueAt = parsed.dueAt;
    // 稳定指令标识：只由来源设备与指令正文派生，绝不包含解析后的 dueAt。
    // 否则同一指令跨天重试会因相对日期被重新计算而生成不同标识，导致重复创建事项。
    const commandKey = createHash('sha256')
      .update(JSON.stringify(['command', req.clientId?.trim() || '', req.device, req.modality, text]))
      .digest('hex')
      .slice(0, 24);
    const task = deps.assistant.create({
      title: text.slice(0, 60),
      dueAt,
      duePrecision: parsed.precision === 'day' ? 'day' : 'minute',
      ...(parsed.remindAt !== null ? { remindAt: parsed.remindAt } : {}),
      ...(projectId ? { project: projectId } : {}),
      ...(req.clientId?.trim() ? { clientId: commandKey } : {}),
    });
    await deps.brain.remember({
      scopeType: projectId ? 'project' : 'domain',
      scopeId: projectId ?? 'ops',
      kind: 'fact',
      title: `指令事项：${text.slice(0, 48)}`,
      content: `${text}（来源：${req.device}/${req.modality}）`,
      tags: ['command', req.device, req.modality],
      sourceRefs: [{ sourceType: 'assistant', path: `command:${id}`, recordId: task.id, at: now }],
    });
    return {
      id,
      intent: 'ops_task',
      domains: ['ops'],
      summary: `已创建个人事项「${task.title}」并同步写入知识大脑`,
      data: {
        taskId: task.id,
        title: task.title,
        status: task.status,
      },
      at: now,
    };
  }

  if (hasCodeOrDoc) {
    const matchedDomains: string[] = [];
    if (/(?:文档|方案|标书|报告|周报|word|markdown|纪要)/iu.test(text)) matchedDomains.push('docs');
    if (/(?:代码|接口|修复|重构|bug|测试|开发|脚本)/iu.test(text)) matchedDomains.push('code');
    if (/(?:excel|表格|报销|统计|数据)/iu.test(text)) matchedDomains.push('data');
    if (hasOps) matchedDomains.push('ops');
    if (matchedDomains.length === 0) matchedDomains.push(domainId ?? 'code');

    const recalled = await deps.brain.recall({
      query: text,
      projectId,
      domainId: matchedDomains[0],
      graphHops: 1,
      tokenBudget: 1200,
    });

    return {
      id,
      intent: 'studio_pipeline',
      domains: matchedDomains,
      summary: `已识别为${matchedDomains.length > 1 ? '跨领域复合' : '专业领域'}任务（${matchedDomains.join(' → ')}），可由工作台自动推进引擎执行`,
      data: {
        projectId: projectId ?? null,
        domains: matchedDomains,
        isComposite: matchedDomains.length > 1,
        contextPreview: recalled.contextText,
        recentItemIds: req.activeContext?.recentItemIds ?? [],
      },
      at: now,
    };
  }

  // Default fallback: submit to multi-agent WorkService
  const workTask = deps.work.submit({ text });
  return {
    id,
    intent: 'work_dispatch',
    domains: ['ops'],
    summary: `已分派给多 Agent 协作运行时：${workTask.title}`,
    data: {
      workTaskId: workTask.id,
      status: workTask.status,
      title: workTask.title,
    },
    at: now,
  };
}
