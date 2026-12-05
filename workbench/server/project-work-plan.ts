import { createHash } from 'node:crypto';
import { ProjectManagerError } from './project-manager.ts';
import type { ProjectWorkPlan, ProjectWorkPlanTask, ProjectWorkSource } from '../shared/project-manager.ts';

const fail = (message: string): never => { throw new ProjectManagerError(400, '工作项计划：' + message); };
const record = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const text = (value: unknown, label: string, max: number): string => {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0') || value.length > max) return fail(`${label}需为 1–${max} 个字符`);
  return value.trim();
};
const knownKeys = (value: Record<string, unknown>, allowed: string[], label: string) => {
  const unknown = Object.keys(value).filter(key => !allowed.includes(key));
  if (unknown.length) fail(`${label}包含不支持的字段：${unknown.join('、')}`);
};

export function parseProjectWorkPlan(input: unknown): ProjectWorkPlan {
  let value: unknown = input;
  let serialized: string;
  try { serialized = typeof input === 'string' ? input : JSON.stringify(input); }
  catch { return fail('不是可读取的计划数据'); }
  if (typeof serialized !== 'string' || Buffer.byteLength(serialized, 'utf8') > 512 * 1024) return fail('输入需在 512 KiB 以内');
  if (typeof input === 'string') {
    const raw = input.trim();
    const fenced = /^```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```$/iu.exec(raw);
    try { value = JSON.parse(fenced?.[1] ?? raw); } catch { return fail('需要完整 JSON 对象或单个 JSON 代码块；可在“修正计划数据”中调整旧产物'); }
  }
  if (!record(value)) return fail('根节点需为对象');
  knownKeys(value, ['version', 'summary', 'tasks'], '计划');
  if (value.version !== 1) return fail('仅支持 version: 1');
  if (!Array.isArray(value.tasks) || value.tasks.length < 1 || value.tasks.length > 50) return fail('需包含 1–50 个工作项');
  const summary = text(value.summary, '摘要', 2000);
  const seen = new Set<string>();
  const tasks = value.tasks.map((value, index): ProjectWorkPlanTask => {
    const label = `第 ${index + 1} 项`;
    if (!record(value)) return fail(label + '需为对象');
    knownKeys(value, ['key', 'title', 'description', 'criteria', 'deliveryKind', 'dependsOn', 'milestone', 'targetDate', 'priority', 'estimatedMinutes'], label);
    const key = text(value.key, label + '编号', 48);
    if (!/^[a-zA-Z0-9_-]+$/u.test(key) || seen.has(key)) return fail(label + '编号无效或重复');
    seen.add(key);
    if (!Array.isArray(value.criteria) || value.criteria.length < 1 || value.criteria.length > 12) return fail(label + '需有 1–12 条验收标准');
    if (typeof value.deliveryKind !== 'string' || !['implementation', 'document'].includes(value.deliveryKind)) return fail(label + '交付类型需为 implementation 或 document');
    if (!Array.isArray(value.dependsOn) || value.dependsOn.length > 20 || value.dependsOn.some(key => typeof key !== 'string') || new Set(value.dependsOn).size !== value.dependsOn.length) return fail(label + '依赖需为最多 20 个不重复的计划内编号');
    const targetDate = value.targetDate ?? null;
    if (targetDate !== null && (typeof targetDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(targetDate) || !Number.isFinite(Date.parse(targetDate + 'T00:00:00Z')) || new Date(targetDate + 'T00:00:00Z').toISOString().slice(0, 10) !== targetDate)) return fail(label + '目标日期无效');
    const priority = value.priority === undefined ? 'normal' : value.priority;
    if (typeof priority !== 'string' || !['high', 'normal', 'low'].includes(priority)) return fail(label + '优先级无效');
    const estimatedMinutes = value.estimatedMinutes === undefined ? 0 : value.estimatedMinutes;
    if (typeof estimatedMinutes !== 'number' || !Number.isSafeInteger(estimatedMinutes) || estimatedMinutes < 0 || estimatedMinutes > 1000000) return fail(label + '预计投入需为 0–1000000 的整数分钟');
    return { key, title: text(value.title, label + '名称', 160), description: text(value.description, label + '需求', 8000),
      criteria: value.criteria.map(line => text(line, label + '验收标准', 1000)), deliveryKind: value.deliveryKind as ProjectWorkPlanTask['deliveryKind'],
      dependsOn: value.dependsOn as string[], milestone: value.milestone == null ? null : text(value.milestone, label + '里程碑分组', 100),
      targetDate, priority: priority as ProjectWorkPlanTask['priority'], estimatedMinutes };
  });
  const ordered: ProjectWorkPlanTask[] = []; const pending = new Set(tasks.map(task => task.key));
  while (pending.size) {
    const ready = tasks.find(task => pending.has(task.key) && task.dependsOn.every(key => seen.has(key) && !pending.has(key)));
    if (!ready) return fail('依赖存在循环、自依赖或引用不存在的编号；依赖只能指向本次计划内工作项');
    ordered.push(ready); pending.delete(ready.key);
  }
  return structuredClone({ version: 1, summary, tasks: ordered });
}

export function projectWorkPlanFingerprint(projectId: string, source: ProjectWorkSource, plan: ProjectWorkPlan): string {
  const canonical = { ...plan, tasks: [...plan.tasks].sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0).map(task => ({ ...task, dependsOn: [...task.dependsOn].sort() })) };
  return createHash('sha256').update(JSON.stringify({ projectId, source: { runId: source.runId, taskId: source.taskId, outputHash: source.outputHash }, plan: canonical })).digest('hex');
}

export const PROJECT_WORK_PLAN_GUIDANCE = `你需要输出可导入的工程工作项计划，只返回一个完整 JSON 对象，不附加 Markdown 正文或执行命令。
格式：{"version":1,"summary":"范围、未确定项与资料引用","tasks":[{"key":"t1","title":"名称","description":"具体需求、输入、资料来源与范围","criteria":["可核对的验收标准"],"deliveryKind":"implementation","dependsOn":[],"milestone":"第一阶段","targetDate":null,"priority":"normal","estimatedMinutes":0}]}。
1–50 项；编号为不重复的英文、数字、下划线或连字符，最多48字。每项名称最多160字、需求最多8000字、验收标准1–12条且每条最多1000字。依赖只能引用本计划编号，最多20个且无环。implementation 为实际项目文件实现，document 为文档产物。priority 为 high/normal/low；目标日期为 YYYY-MM-DD 或 null，无法确定时用 null；预计投入为整数分钟，未知时用0。里程碑为分组名称或null。不得包含状态、已完成、负责人、命令、工作路径或未支持字段。估计与未确定事实写清依据，不虚构来源。这里只生成待核对计划，不创建工作项、不执行项目、不宣称验收通过。`;
