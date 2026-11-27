import type { Item, Store } from '../store.ts';
import type { Task as AssistantTask } from '../assistant/types.ts';
import { MemoryStore, termsOf } from './memory.ts';
import { newId, WorkStore } from './store.ts';
import type {
  PendingAction, RoleId, ToolDefinition, ToolGateway, WorkTask
} from './types.ts';

export class ToolError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/** 工具清单同时是权限表：角色只能用自己清单里的工具，对外动作不在这里直接执行。 */
export const TOOLS: Record<string, ToolDefinition> = {
  'sources.search': {
    name: 'sources.search', description: '在已采集的收集箱原文中检索相关记录，跳过验证码和图片',
    access: 'read', roles: ['work', 'memory', 'execute']
  },
  'sources.get': {
    name: 'sources.get', description: '按条目标识读取一条来源原文',
    access: 'read', roles: ['work', 'memory', 'execute']
  },
  'tasks.list': {
    name: 'tasks.list', description: '读取已跟踪的事项、截止和状态',
    access: 'read', roles: ['memory', 'schedule']
  },
  'memory.query': {
    name: 'memory.query', description: '检索共同记忆中可回查的事实与关联',
    access: 'read', roles: ['memory', 'schedule']
  },
  'artifacts.write': {
    name: 'artifacts.write', description: '在本机写出草稿、清单或材料入口（只写 runtime/artifacts）',
    access: 'write-local', roles: ['execute']
  },
  'action.propose': {
    name: 'action.propose', description: '登记一个对外动作提案，等待用户确认；不会自行发送',
    access: 'write-local', roles: ['execute']
  }
};

export type ToolDeps = {
  sources: Store;
  tasks: () => AssistantTask[];
  memory: MemoryStore;
  work: WorkStore;
  timeZone: string;
};

/** 网关负责鉴权、额度、留痕和结果封装；handler 只拿到已授权的工具。 */
export class ToolGatewayImpl implements ToolGateway {
  used = 0;
  private role: RoleId;
  private task: WorkTask;
  private deps: ToolDeps;
  private report: (type: string, message: string, data?: Record<string, unknown>) => void;

  constructor(role: RoleId, task: WorkTask, deps: ToolDeps, report: ToolGatewayImpl['report']) {
    this.role = role;
    this.task = task;
    this.deps = deps;
    this.report = report;
  }

  async call<T>(name: string, args: Record<string, unknown> = {}): Promise<T> {
    const definition = TOOLS[name];
    if (!definition) throw new ToolError('unknown-tool', '没有这个工具：' + name);
    if (!definition.roles.includes(this.role)) {
      throw new ToolError('not-allowed', '角色「' + this.role + '」无权调用 ' + name);
    }
    if (definition.access === 'external') {
      throw new ToolError('need-confirm', '对外动作必须先登记提案并取得确认');
    }
    if (this.used >= this.task.budget.maxTools) {
      throw new ToolError('budget', '本任务的工具调用额度已用完');
    }
    this.used++;
    const started = Date.now();
    try {
      const result = await this.invoke(name, args);
      this.report('tool', this.role + ' 调用 ' + name, { tool: name, args: summarizeArgs(args), millis: Date.now() - started });
      return result as T;
    } catch (error) {
      const message = error instanceof Error ? error.message : '工具调用失败';
      this.report('tool-failed', this.role + ' 调用 ' + name + ' 失败：' + message, { tool: name });
      throw error;
    }
  }

  private async invoke(name: string, args: Record<string, unknown>): Promise<unknown> {
    switch (name) {
      case 'sources.search': return this.searchSources(text(args, 'query', 200), integer(args, 'limit', 5, 1, 10));
      case 'sources.get': return this.getSource(text(args, 'itemId', 64));
      case 'tasks.list': return this.listTasks(args);
      case 'memory.query': return this.queryMemory(text(args, 'query', 200), integer(args, 'limit', 5, 1, 10));
      case 'artifacts.write': return this.writeArtifact(args);
      case 'action.propose': return this.proposeAction(args);
      default: throw new ToolError('unknown-tool', '没有这个工具：' + name);
    }
  }

  private searchSources(query: string, limit: number): unknown {
    const terms = termsOf(query);
    if (!terms.length) return { items: [], note: '没有可检索的词' };
    const rows = this.deps.sources.list(500).items
      .filter(item => !item.signals?.sensitive && item.kind !== 'image')
      .map(item => {
        const haystack = [item.title, item.text, item.ai?.title, item.ai?.summary, ...(item.ai?.tags ?? [])]
          .filter(Boolean).join('\n').toLowerCase();
        const matched = terms.filter(term => haystack.includes(term));
        return { item, matched, score: matched.length };
      })
      .filter(row => row.score > 0)
      .sort((a, b) => b.score - a.score || b.item.receivedAt - a.item.receivedAt)
      .slice(0, limit);
    return {
      items: rows.map(row => ({
        itemId: row.item.id,
        title: (row.item.ai?.title || row.item.title || row.item.text.split('\n')[0]).slice(0, 100),
        excerpt: row.item.text.slice(0, 400),
        at: row.item.createdAt,
        kind: row.item.kind,
        app: row.item.app,
        reason: '命中：' + row.matched.slice(0, 4).join('、')
      }))
    };
  }

  private getSource(itemId: string): unknown {
    const item: Item | undefined = this.deps.sources.get(itemId);
    if (!item) throw new ToolError('not-found', '来源不存在或已被清理');
    return {
      itemId: item.id,
      title: item.title || item.ai?.title || '',
      text: item.text.slice(0, 4000),
      at: item.createdAt,
      kind: item.kind,
      app: item.app,
      source: item.source,
      coverage: item.kind === 'notification' ? 'fragment' : 'full',
      sensitive: Boolean(item.signals?.sensitive)
    };
  }

  private listTasks(args: Record<string, unknown>): unknown {
    const query = typeof args.query === 'string' ? args.query.trim() : '';
    const terms = termsOf(query);
    const limit = integer(args, 'limit', 10, 1, 30);
    const rows = this.deps.tasks()
      .filter(task => task.status === 'open' || task.status === 'review' || task.status === 'waiting')
      .map(task => {
        const haystack = [task.title, task.person, task.project].filter(Boolean).join(' ').toLowerCase();
        const matched = terms.filter(term => haystack.includes(term));
        return { task, matched };
      })
      .filter(row => !terms.length || row.matched.length > 0)
      .sort((a, b) => (a.task.dueAt ?? Number.MAX_SAFE_INTEGER) - (b.task.dueAt ?? Number.MAX_SAFE_INTEGER))
      .slice(0, limit);
    return {
      tasks: rows.map(row => ({
        id: row.task.id, title: row.task.title, kind: row.task.kind, status: row.task.status,
        person: row.task.person, project: row.task.project, dueAt: row.task.dueAt
      }))
    };
  }

  private queryMemory(query: string, limit: number): unknown {
    return {
      entries: this.deps.memory.query(query, limit).map(hit => ({
        subject: hit.entry.subject, text: hit.entry.text, kind: hit.entry.kind,
        tags: hit.entry.tags, updatedAt: hit.entry.updatedAt, score: hit.score
      }))
    };
  }

  private writeArtifact(args: Record<string, unknown>): unknown {
    const name = text(args, 'name', 70);
    if (!/^[a-z0-9][a-z0-9-]{0,60}\.md$/.test(name)) {
      throw new ToolError('bad-name', '产物文件名只能用小写字母、数字和连字符，并以 .md 结尾');
    }
    const title = text(args, 'title', 120);
    const kind = ['draft', 'checklist', 'brief', 'note'].includes(String(args.kind)) ? args.kind as 'draft' | 'checklist' | 'brief' | 'note' : 'note';
    const content = text(args, 'content', 20000);
    const artifact = this.deps.work.writeArtifact({
      rootId: this.task.rootId, taskId: this.task.id, name, title, kind, content
    });
    return { id: artifact.id, name: artifact.name, title: artifact.title, bytes: artifact.bytes };
  }

  private proposeAction(args: Record<string, unknown>): unknown {
    const kind = args.kind === 'external' ? 'external' : 'send-message';
    const target = text(args, 'target', 200);
    const content = text(args, 'content', 4000);
    const note = typeof args.note === 'string' ? args.note.slice(0, 500) : '';
    // 重试时同一个提案只保留一条，用户已经做的确认/拒绝不会被重置。
    const existing = this.deps.work.actions(this.task.rootId)
      .find(value => value.taskId === this.task.id && value.target === target && value.content === content);
    if (existing) return { id: existing.id, target: existing.target, status: existing.status };
    const action: PendingAction = {
      id: newId(), rootId: this.task.rootId, taskId: this.task.id, kind, target, content,
      risk: 'high', status: 'pending', createdAt: Date.now(), decidedAt: null,
      note: note || '本机没有对外发送通道，确认后需要你手动完成'
    };
    this.deps.work.addAction(action);
    return { id: action.id, target: action.target, status: action.status };
  }
}

function text(args: Record<string, unknown>, key: string, max: number): string {
  const value = args[key];
  if (typeof value !== 'string' || !value.trim()) throw new ToolError('bad-args', '参数 ' + key + ' 不能为空');
  return value.trim().slice(0, max);
}

function integer(args: Record<string, unknown>, key: string, fallback: number, min: number, max: number): number {
  const value = args[key];
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

function summarizeArgs(args: Record<string, unknown>): Record<string, unknown> {
  const summary: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) {
    if (key === 'content') summary.bytes = typeof value === 'string' ? Buffer.byteLength(value) : 0;
    else if (typeof value === 'string') summary[key] = value.slice(0, 80);
    else summary[key] = value;
  }
  return summary;
}
