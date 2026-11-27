import type { RoleDefinition, RoleId } from './types.ts';

const MINUTE = 60_000;

/** 角色定义长期保存：职责、工具、可读范围、输出格式和额度都在这里，运行实例按任务启动。 */
export const ROLES: Record<RoleId, RoleDefinition> = {
  orchestrator: {
    id: 'orchestrator',
    name: '统筹',
    responsibility: '接住交办与事件，明确目标，选角色、拆任务、管依赖、汇总与验收',
    tools: [],
    reads: ['子任务输出', '共同记忆', '收集箱'],
    output: '协作计划、负责人、当前进展与交付结果',
    budget: { maxTasks: 6, maxTools: 4, maxModelCalls: 2, maxMillis: 2 * MINUTE }
  },
  work: {
    id: 'work',
    name: '工作',
    responsibility: '从交办、通知、消息和导入内容中识别工作事项，保留出处、联系人、责任人、截止和覆盖范围',
    tools: ['sources.get', 'sources.search'],
    reads: ['收集箱原文', '来源元数据'],
    output: '事项清单：标题、类型、责任人、项目、截止与原文引用',
    budget: { maxTasks: 2, maxTools: 4, maxModelCalls: 1, maxMillis: MINUTE }
  },
  memory: {
    id: 'memory',
    name: '记忆',
    responsibility: '检索已有来源、共同记忆和事项关联，给出可回查的背景材料',
    tools: ['sources.search', 'sources.get', 'memory.query', 'tasks.list'],
    reads: ['收集箱', '共同记忆', '已跟踪事项'],
    output: '背景摘要与材料引用，每条带来源和命中原因',
    budget: { maxTasks: 2, maxTools: 8, maxModelCalls: 1, maxMillis: MINUTE }
  },
  schedule: {
    id: 'schedule',
    name: '安排',
    responsibility: '汇总日程、项目、负荷与空闲，处理优先级、冲突和提醒等级',
    tools: ['tasks.list', 'memory.query'],
    reads: ['已跟踪事项与截止', '共同记忆'],
    output: '冲突清单、负荷统计、可执行安排与提醒等级',
    budget: { maxTasks: 2, maxTools: 6, maxModelCalls: 1, maxMillis: MINUTE }
  },
  execute: {
    id: 'execute',
    name: '执行',
    responsibility: '准备本地产物（草稿、清单、材料入口）；对外发送只登记待确认动作，不自行发出',
    tools: ['artifacts.write', 'action.propose', 'sources.get'],
    reads: ['工作与记忆输出', '收集箱'],
    output: '可编辑草稿、执行清单、材料入口与待确认动作',
    budget: { maxTasks: 2, maxTools: 8, maxModelCalls: 2, maxMillis: 2 * MINUTE }
  }
};

export const ROLE_ORDER: RoleId[] = ['orchestrator', 'work', 'memory', 'schedule', 'execute'];

export function roleOf(id: string): RoleDefinition {
  const role = ROLES[id as RoleId];
  if (!role) throw new Error('未知的协作角色：' + id);
  return role;
}
